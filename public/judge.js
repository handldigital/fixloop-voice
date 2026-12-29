'use strict';
const el=id=>document.getElementById(id);
const money=cents=>(cents/100).toLocaleString('en-US',{style:'currency',currency:'USD'});
let review,choice,timer,poll;
function page(id){
  clearInterval(timer);
  clearInterval(poll);
  for(const name of ['pair','review','result']) el(name).hidden=name!==id;
  document.querySelectorAll('li').forEach((step,index)=>{
    if(index===['pair','review','result'].indexOf(id)) step.setAttribute('aria-current','step');
    else step.removeAttribute('aria-current');
  });
  el('error').hidden=true;
  el(id).querySelector('h1').focus();
}
function reset(message){
  review=choice=null;
  el('code').value='';
  el('old').textContent=el('total').textContent='';
  el('confirm').hidden=true;
  el('choose').hidden=false;
  page('pair');
  if(message){el('error').textContent=message;el('error').hidden=false;}
  el('code').focus();
}
async function post(path,data,token){
  const headers={'Content-Type':'application/json'};
  if(token) headers.Authorization='Bearer '+token;
  const res=await fetch('/api/judge/'+path,{method:'POST',credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(6000),headers,body:JSON.stringify(data)});
  if(res.status===429) throw new Error('Too many attempts. Wait one minute before trying again.');
  if(!res.ok) throw new Error('This review is unavailable. Check the code or ask for the latest one on the call.');
  return res.json();
}
el('pair-form').onsubmit=async event=>{
  event.preventDefault();
  const button=event.target.querySelector('button');
  if(button.disabled) return;
  button.disabled=true;
  try{
    review=await post('pair',{code:el('code').value});
    el('code').value='';
    el('total').textContent=money(review.amountCents);
    el('history').hidden=!review.previousCents;
    if(review.previousCents) el('old').textContent=money(review.previousCents);
    page('review');
    const expires=Date.now()+review.remainingMs;
    const tick=()=>{
      const seconds=Math.ceil((expires-Date.now())/1000);
      if(seconds<=0) return reset('This quote expired. Request a new code on the call.');
      el('remaining').textContent='Review expires in '+Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
    };
    const paired=review;
    let checking=false;
    poll=setInterval(async()=>{
      if(checking||review!==paired||el('submit').disabled)return;
      checking=true;
      try {
        const current=await post('status',{},paired.token);
        if(!current.active)throw new Error();
      } catch {
        if(review===paired&&!el('submit').disabled)
          reset('This review is no longer available. Ask for a new code on the call.');
      } finally { checking=false; }
    },1500);
    timer=setInterval(tick,1000);
    tick();
  }catch(e){reset(e instanceof TypeError?'Connection lost. Ask for a new code on the call.':e.message);}
  finally{button.disabled=false;}
};
for(const action of ['approve','decline']) el(action).onclick=()=>{
  choice=action;
  el('choose').hidden=true;
  el('confirm').hidden=false;
  el('confirm-text').textContent='Send your decision for '+money(review.amountCents)+' to the caller?';
  el('submit').textContent=choice==='approve'?'Confirm approval':'Confirm decline';
  el('submit').focus();
};
el('back').onclick=()=>{
  el('confirm').hidden=true;
  el('choose').hidden=false;
  el(choice).focus();
  choice=null;
};
el('submit').onclick=async()=>{
  if(!review||!choice||el('submit').disabled) return;
  el('submit').disabled=el('back').disabled=true;
  clearInterval(timer);
  clearInterval(poll);
  const {version,amountCents,token}=review;
  try{
    const result=await post('decision',{version,amountCents,decision:choice,confirmed:true},token);
    el('outcome').textContent=money(amountCents)+(result.decision==='approve'?' approved':' declined');
    review=choice=null;
    page('result');
  }catch(e){reset(e instanceof TypeError?'Unable to verify the result. Check the call before retrying.':e.message);}
  finally{el('submit').disabled=el('back').disabled=false;}
};
el('again').onclick=()=>reset();
window.addEventListener('pageshow',event=>{if(event.persisted) reset();});
