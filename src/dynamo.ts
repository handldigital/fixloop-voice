import {randomUUID} from 'node:crypto';
import {DynamoDBDocumentClient,GetCommand,QueryCommand,TransactWriteCommand,type TransactWriteCommandInput} from '@aws-sdk/lib-dynamodb';
import {Fault} from './domain.js';

type Row=Record<string,string|number|null|Uint8Array>;
type Entry={value:Row;order:number};
type Change=NonNullable<TransactWriteCommandInput['TransactItems']>[number];
const pk='voice#1',head='!revision',chunk=256*1024;
const unavailable=()=>new Fault('Storage unavailable. Refresh before retrying.',503);

// One staging task, one strongly consistent partition. The working index lets
// interrupt handlers invalidate quotes synchronously. No SQLite or filesystem
// is used in this mode. Each commit includes a conditional partition revision.
// A failed or stale writer stops serving instead of falling back to local data.
export class Dynamo {
  private rows=new Map<string,Entry>();
  private revision=0;
  private ordinal=0;
  private undo?:Map<string,Entry|undefined>;
  private tail=Promise.resolve();
  private failed=false;
  get healthy(){return !this.failed;}
  constructor(private client:DynamoDBDocumentClient,private table:string){}
  private async version(){
    const out=await this.client.send(new GetCommand({TableName:this.table,Key:{pk,sk:head},ConsistentRead:true}));
    return Number(out.Item?.revision??0);
  }
  static async open(client:DynamoDBDocumentClient,table:string){
    if(!/^[A-Za-z0-9_.-]{3,255}$/.test(table))throw new Error('Invalid DynamoDB table name.');
    for(let attempt=0;attempt<3;attempt++){
      const db=new Dynamo(client,table);
      const version=await db.version();
      let start:Record<string,unknown>|undefined;
      const photos=new Map<string,Uint8Array[]>();
      do{
        const page=await client.send(new QueryCommand({TableName:table,ConsistentRead:true,
          KeyConditionExpression:'pk = :pk',ExpressionAttributeValues:{':pk':pk},ExclusiveStartKey:start}));
        for(const item of page.Items??[]){
          if(item.sk===head)continue;
          if(item.parent){
            // DynamoDB TTL deletes each chunk independently, in any order.
            if(Number(item.expiresAt)*1000<=Date.now())continue;
            const pieces=photos.get(item.parent)??[];
            pieces[item.part]=item.bytes;
            photos.set(item.parent,pieces);
          }else{
            if(!item.value||!Number.isSafeInteger(item.order))throw unavailable();
            db.ordinal=Math.max(db.ordinal,item.order);
            db.rows.set(item.sk,{value:item.value,order:item.order});
          }
        }
        start=page.LastEvaluatedKey;
      }while(start);
      if(version!==await db.version())continue;
      db.revision=version;
      for(const [key,pieces] of photos){
        const record=db.rows.get(key);
        if(record&&Number(record.value.expiresAt)>Date.now()&&
          Array.from(pieces).every(piece=>piece instanceof Uint8Array))
          record.value.photo=Buffer.concat(pieces);
      }
      return db;
    }
    throw unavailable();
  }
  get(key:string){
    if(this.failed)throw unavailable();
    return this.rows.get(key)?.value;
  }
  all(prefix:string){
    if(this.failed)throw unavailable();
    return [...this.rows].filter(([key])=>key.startsWith(prefix)).sort((a,b)=>a[1].order-b[1].order).map(([,row])=>row.value);
  }
  put(key:string,value?:Row){
    if(!this.undo)return this.transaction<void>(()=>this.put(key,value));
    const old=this.rows.get(key);
    if(!this.undo.has(key))this.undo.set(key,old);
    if(value)this.rows.set(key,{value,order:old?.order??++this.ordinal});
    else this.rows.delete(key);
  }
  transaction<T>(fn:()=>T):T{
    if(this.failed)throw unavailable();
    if(this.undo)return fn();
    const undo=this.undo=new Map<string,Entry|undefined>();
    try{
      const result=fn();
      if(undo.size)this.commit(undo);
      return result;
    }catch(error){
      for(const [key,old] of undo)if(old)this.rows.set(key,old);else this.rows.delete(key);
      throw error;
    }finally{this.undo=undefined;}
  }
  private commit(undo:Map<string,Entry|undefined>){
    const TableName=this.table;
    const previous=this.revision;
    const writes:Change[]=[{Put:{TableName,Item:{pk,sk:head,revision:previous+1},
      ConditionExpression:previous===0?'attribute_not_exists(pk)':'revision = :prior',
      ExpressionAttributeValues:previous===0?undefined:{':prior':previous}}}];
    for(const [sk,old] of undo){
      const row=this.rows.get(sk);
      const before=old?.value.photo;
      const photo=row?.value.photo;
      if(row){
        const value={...row.value};
        if(photo instanceof Uint8Array)value.photo=null;
        if(Buffer.byteLength(JSON.stringify(value))>380*1024)throw new Fault('Record size limit reached.',413);
        writes.push({Put:{TableName,Item:{pk,sk,order:row.order,value}}});
      }else writes.push({Delete:{TableName,Key:{pk,sk}}});
      // Keep photo expiry separate from the approval history. Delete obsolete
      // chunks immediately on rejection and use TTL as a backstop for expiry.
      if(before!==photo){
        const size=photo instanceof Uint8Array?photo.length:0;
        const prior=before instanceof Uint8Array?before.length:0;
        if(size>3*1024*1024)throw new Fault('Choose a smaller photo.',413);
        for(let offset=0;offset<Math.max(size,prior);offset+=chunk){
          const part=offset/chunk,Key={pk,sk:'photo#'+sk+'#'+part};
          if(photo instanceof Uint8Array&&offset<size)writes.push({Put:{TableName,Item:{...Key,parent:sk,part,
            bytes:photo.subarray(offset,offset+chunk),expiresAt:Math.ceil(Number(row!.value.expiresAt)/1000)}}});
          else writes.push({Delete:{TableName,Key}});
        }
      }
    }
    if(writes.length>100)throw unavailable();
    this.revision++;
    const command=new TransactWriteCommand({TransactItems:writes,ClientRequestToken:randomUUID()});
    this.tail=this.tail.then(async()=>{
      if(!this.failed)await this.client.send(command);
    }).catch(()=>{
      this.failed=true;
      console.error('DynamoDB transaction failed. Writer disabled.');
    });
  }
  async flush(){
    await this.tail;
    if(this.failed)throw unavailable();
  }
  close(){ /* the service owns the SDK client */ }
}
