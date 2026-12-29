// Optional browser rehearsal. A transcript must be reviewed and explicitly sent.
(() => {
  const panel = document.querySelector('#voice-controls');
  if (!panel) return;
  const input = document.querySelector('#reply');
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const synth = window.speechSynthesis;
  let current, listening, version, playing;
  const note = document.createElement('small');
  note.setAttribute('role', 'status');
  note.style.cssText = 'display:block;line-height:1.45;margin:5px 0 8px;font-size:12px;color:inherit';
  const hint = Recognition ? 'Practice only. Your browser may send audio to its speech service. Use fictional details and review before sending.' : 'Voice input unavailable in this browser. Type your reply instead.';
  const button = label => {
    const element = document.createElement('button');
    element.type = 'button';
    element.style.cssText='background:transparent;color:inherit;border:1px solid currentColor;border-radius:8px;padding:7px 10px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;margin:3px 8px 0 0';
    element.textContent = label;
    panel.append(element);
    return element;
  };
  const listen = button('Hear prompt');
  const dictate = button('Dictate reply');
  const consent = document.createElement('label');
  consent.style.cssText='display:flex;align-items:center;gap:6px;font-size:12px;margin-top:5px;';
  const check = document.createElement('input');
  check.type='checkbox';
  check.style.cssText='appearance:auto;width:15px;height:15px;flex:none;margin:0';
  consent.append(check,'Enable browser dictation for this practice session');
  panel.append(note, consent);
  note.textContent = hint;
  if(!Recognition) {consent.hidden=true;consent.style.display='none';dictate.hidden=true;}
  if(!synth) listen.hidden=true;
  function stopAudio() {
    if(playing) {playing=null;synth.cancel();}
    listen.textContent='Hear prompt';
  }
  function stopMic() {
    const speech=listening;
    listening=null;
    speech?.abort();
    dictate.textContent='Dictate reply';
  }
  function reset(){stopAudio();stopMic();note.textContent=hint;}
  check.onchange=()=>{stopMic();dictate.disabled=!check.checked;note.textContent=hint;};
  dictate.disabled=true;
  listen.onclick=()=>{
    if(playing) return stopAudio();
    stopMic();
    const text=current?.events.findLast(e=>e.speaker==='agent')?.text;
    if(!text) return;
    const speech = new SpeechSynthesisUtterance(text.replace(/\$(\d+)(?:\.(\d+))?/g,(_,d,c)=>d+' dollars'+(c?' and '+c+' cents':'')));
    speech.lang='en-IN';
    speech.onend=()=>{if(playing===speech)stopAudio();};
    speech.onerror=()=>{if(playing===speech){stopAudio();note.textContent='Read the last prompt in the transcript.';}};
    playing=speech;
    listen.textContent='Stop playback';
    synth.speak(speech);
  };
  dictate.onclick=()=>{
    if(listening){reset();return;}
    if(!Recognition || !current || !check.checked || current.calling || current.state.status!=='active') return;
    stopAudio();
    const speech=new Recognition();
    speech.lang='en-IN';
    speech.continuous=false;
    speech.interimResults=false;
    const original=input.value;
    speech.onresult=event=>{
      if(speech!==listening || original!==input.value) return;
      const result=event.results[0][0].transcript;
      input.value=result.slice(0,500);
      input.dispatchEvent(new Event('input',{bubbles:true}));
      input.focus();
      note.textContent='Check the transcript and amount. Send when ready.';
    };
    speech.onerror=()=>{if(speech===listening)note.textContent='Dictation unavailable. Type your reply or check microphone access.';};
    speech.onend=()=>{
      if(speech!==listening)return;
      listening=null;
      dictate.textContent='Dictate reply';
      if(note.textContent==='Listening…')note.textContent=hint;
    };
    listening=speech;
    dictate.textContent='Cancel dictation';
    note.textContent='Listening…';
    try{speech.start();}catch{reset();note.textContent='Dictation unavailable. Type your reply.';}
  };
  document.addEventListener('repair-render',({detail:{repair}})=>{
    const key=repair?.id+'-'+repair?.revision;
    if(key!==version)reset();
    version=key;
    current=repair;
    panel.hidden=!repair||repair.calling||repair.state.status!=='active';
  });
  window.addEventListener('pagehide',reset);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)reset();});
})();
