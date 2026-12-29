import type {DatabaseSync,SQLInputValue} from 'node:sqlite';
import type {Dynamo} from './dynamo.js';
export type Database=DatabaseSync|Dynamo;
export function remote(db:Database):db is Dynamo{return 'flush' in db;}
export function transaction<T>(db:Database,run:()=>T){
  if(remote(db))return db.transaction(run);
  if(db.isTransaction)return run();
  db.exec('BEGIN IMMEDIATE');
  try{const value=run();db.exec('COMMIT');return value;}
  catch(err){db.exec('ROLLBACK');throw err;}
}

// Both backends use the same state transitions. Names and columns come only
// from server-defined rows. User input is always a bound value.
export class Records<T extends Record<string,string|number|null|Uint8Array>>{
  constructor(private db:Database,private name:string,private keys:(keyof T & string)[]){}
  private key(parts:unknown[]){return this.name+'#'+JSON.stringify(parts);}
  private get where(){return this.keys.map(k=>k+'=?').join(' AND ');}
  get(...parts:string[]):T|undefined{
    if(remote(this.db))return this.db.get(this.key(parts)) as T|undefined;
    return this.db.prepare('SELECT * FROM '+this.name+' WHERE '+this.where).get(...parts) as T|undefined;
  }
  all():T[]{
    if(remote(this.db))return this.db.all(this.name+'#') as T[];
    return this.db.prepare('SELECT * FROM '+this.name+' ORDER BY rowid').all() as T[];
  }
  put(row:T){
    if(remote(this.db))return this.db.put(this.key(this.keys.map(k=>row[k])),row);
    const cols=Object.keys(row);
    if(cols.some(k=>!/^[a-zA-Z_]+$/.test(k)))throw new Error('Invalid column.');
    const updates=cols.filter(k=>!this.keys.includes(k)).map(k=>k+'=excluded.'+k);
    this.db.prepare('INSERT INTO '+this.name+' ('+cols.join(',')+') VALUES ('+cols.map(()=>'?').join(',')+
      ') ON CONFLICT('+this.keys.join(',')+') DO UPDATE SET '+updates.join(','))
      .run(...Object.values(row) as SQLInputValue[]);
  }
  remove(...parts:string[]){
    if(remote(this.db))this.db.put(this.key(parts));
    else this.db.prepare('DELETE FROM '+this.name+' WHERE '+this.where).run(...parts);
  }
}
