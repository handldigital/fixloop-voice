// Only remove discourse markers at the edges of an answer. Do not remove
// qualifiers, questions, prices or negative words from the middle.
export function conversational(text:string) {
  return text.replace(/^(?:(?:well|um+|uh+|erm|so|oh|alright|all right) ){1,3}/,'')
    .replace(/ (?:sir|ma'am|maam|madam)$/,'')
    .replace(/ (?:thanks(?: a lot)?|thank you(?: very much)?)$/,'');
}

const positive=/^(?:yes|yup|yep|yeah|sure(?: thing)?|okay|ok|absolutely|certainly|of course|definitely)(?: |$)/;
const confirmation=/^(?:(?:that|it)(?:'s| is| sounds) )?(?:exactly (?:right|correct)|right|correct|exactly|spot on|sounds (?:right|correct))(?: to me)?$/;
export function confirms(text:string,scope:'price'|'decision'='price'){
  const reply=conversational(text);
  // Acknowledging the price is not a choice to spend. Keep these two
  // readbacks distinct even when a caller uses an explicit confirm verb.
  if(scope==='decision'?/\b(?:cost|amount|price|total|quote)\b/.test(reply):/\b(?:decision|choice)\b/.test(reply)) return false;
  if(/^(?:yes|yeah|yep|yup)$/.test(reply)) return true;
  // A confirmation names either the value just heard or the decision just
  // read back. Do not remove trailing numbers, exceptions or alternatives.
  if(/^(?:yes|yep|yup|yeah) (?:that(?:'s| is)|it(?:'s| is)) the (?:(?:right|correct|exact|final) )?(?:price|amount|quote|total|cost)$/.test(reply)) return true;
  if(/^(?:(?:yes|yep|yup|yeah) )?i confirm (?:my|the|that|this) (?:choice|decision)$/.test(reply)) return true;
  if(/^(?:yes|yep|yup|yeah) (?:go ahead|proceed|do it|that(?:'s| is) (?:right|correct)) please$/.test(reply)) return true;
  if(scope==='decision'&&/^(?:(?:yes|yeah|yep|yup) (?:please )?(?:go ahead|proceed) with (?:it|that)|(?:go ahead|proceed) (?:yes|yep)|i do confirm(?: (?:it|that|my decision))?)$/.test(reply)) return true;
  const answer=reply.replace(/^(?:yes|yeah|yep|yup|absolutely|certainly|definitely) /,'');
  if(/^(?:yes|yeah|yep|yup) (?:(?:that's|that is) (?:the one|it)|(?:please )?(?:do it|proceed|go ahead)|(?:that(?:'s| is) )?my decision|indeed|absolutely|please)$/.test(reply)) return true;
  if(/^(?:(?:that|it)(?:'s| is| sounds) )?(?:absolutely|quite|perfectly|completely) (?:correct|right|accurate)$/.test(answer)) return true;
  if(/^(?:that's it|that is it|precisely|affirmative|i confirm that (?:amount|total|price)|(?:the |that )?(?:amount|total|price) is (?:right|correct))$/.test(answer)) return true;
  if(/^(?:absolutely|certainly|definitely) (?:please )?confirm (?:it|that)$/.test(reply)) return true;
  return confirmation.test(answer)||/^(?:you(?:'ve| have)? got (?:that|it)(?: right| correct)?|that(?:'s| is) exactly (?:it|right)|i confirm (?:that|it))$/.test(answer);
}

export function permissionOrBooking(text:string,booking:boolean){
  const rest=text.replace(positive,'').replace(/ please$/,'');
  if(/^(?:(?:that|it)(?:'s| is| sounds) )?(?:all right|alright|fine|okay|good)(?: with me| by me)$/.test(rest)) return true;
  if(booking){
    if(/^(?:please )?(?:pencil|book|schedule|put) me (?:in|down)(?: for (?:then|that (?:time|window|slot)))?$/.test(rest)) return true;
    if(/^(?:i|we)(?:'ll| will) be (?:home|there|available|free) then$/.test(rest)) return true;
    if(/^(?:that|this|the) (?:appointment|slot|time|window|visit) (?:sounds|is) (?:fine|perfect|great|good|ideal)(?: (?:to|for) me)?$/.test(rest)) return true;
  }
  const instructionOnly=rest.replace(/^(?:by all means |fine by me |sure thing |great |perfect |yes )/,'')
    .replace(/^(?:please |you (?:can|may) |go ahead and |i(?:'m| am) happy for you to |you have my (?:consent|permission) to )/,'');
  if(!booking){
    if(/^(?:send|pass|give|forward|share|relay) (?:along |on )?(?:(?:my|the|those|these) )?(?:repair |job )?(?:information|info|details|it|this|that|them)(?: (?:on|over|along))?(?: (?:to|with) (?:the |a )?plumber)?$/.test(instructionOnly)) return true;
    if(/^(?:give|send|tell) (?:the |a )?plumber (?:about (?:it|this|that|the (?:repair|leak))|(?:the |my )?(?:repair )?(?:details|information|info))$/.test(instructionOnly)) return true;
    if(/^(?:ask for|request|get) (?:the|a) (?:repair )?quote$/.test(instructionOnly)) return true;
    if(/^(?:ask|tell|contact|notify) (?:the |a )?plumber(?: (?:about|for) (?:the |a )?(?:repair|quote|leak))?$/.test(instructionOnly)) return true;
  }else{
    if(/^(?:confirm|book|reserve|schedule) (?:that |the |this )?(?:time|appointment|slot|window|visit|it|that)$/.test(instructionOnly)) return true;
    if(/^(?:(?:(?:that|this|it)(?: time| window| slot)? )?(?:works|fits)(?: perfectly| well| great| just fine)? for me|i can make (?:it|that|that time|the appointment)|(?:that|it)(?:'s| is) a (?:good|great|perfect) time(?: for me)?|i(?:'ll| will) be home then go ahead)$/.test(rest)) return true;
  }
  const instruction=rest.replace(/^(?:(?:that|it)(?:'s| is) (?:fine|good|great|okay)|sounds (?:good|great)|perfect|go ahead)(?: and)? /,'')
    .replace(/^(?:please |you (?:can|may) )/,'');
  if(booking&&/^(?:(?:it|that|this)(?: (?:time|slot|window))? )?(?:suits me|works for me|fits my schedule)(?: perfectly| well| just fine)?$/.test(rest)) return true;
  if(booking&&/^(?:book|schedule|confirm|reserve) (?:it|that|this|(?:the|that|this) (?:visit|time|appointment|slot|window))$/.test(instruction)) return true;
  if(!booking&&/^(?:share|send|pass along|forward) (?:it|that|them|(?:my |the )?(?:info|details|information))(?: (?:to|with) (?:a |the )?plumber)?$/.test(instruction)) return true;
  if(/^(?:please do|please go ahead|you can go ahead|go right ahead|absolutely fine|that's alright|that is alright)$/.test(rest)) return true;
  if(rest!==text&&/^(?:please(?: do)?|please go ahead|(?:you (?:may|can) )?go ahead|you may)?$/.test(rest)) return true;
  if(/^(?:no problem(?: at all)?(?: (?:please )?go ahead)?|(?:that's |that is |it's |it is )?(?:fine|okay|ok)(?: with me)?|sounds (?:good|great)(?: to me)?|of course)$/.test(rest)) return true;
  if(booking) return /^(?:the (?:time|slot|window) you (?:gave me|offered|proposed) (?:is fine|works(?: for me)?)|(?:that|this|it)(?: time| slot| window)? (?:works|would work|is good|is fine)(?: great| perfectly| well)?(?: for me)?|perfect|that(?:'s| is) perfect(?: for me)?|works for me|(?:please )?(?:go ahead and )?book (?:that|it|the slot))$/.test(rest);
  return /^(?:(?:please |you (?:may|can) |you(?:'re| are) welcome to |go ahead and )?(?:share (?:the |my )?(?:repair )?(?:details|information)(?: with (?:a |the )?plumber)?|(?:get|request|ask for) (?:me )?(?:a |the )?quote|ask (?:a |the )?plumber for (?:a |the )?quote)|you have my permission|i give (?:my )?(?:permission|consent))$/.test(rest);
}

export function contained(text:string){
  if(/^(?:yes |yeah |yep )?i(?:'ve got| have| have got) (?:it|the (?:drip|leak)) (?:fully )?contained (?:in|with) (?:a |the |my )?(?:bowl|pan|bucket)$/.test(text)) return true;
  const description=text.replace(/^(?:yes|yep|yeah|yup) /,'')
    .replace(/^(?:(?:it's|it is|the leak is|there's|there is|just|only) ){1,3}/,'')
    .replace(/ (?:with |and )?(?:no (?:immediate )?danger|(?:no ?one|nobody) is in (?:immediate )?danger|it(?:'s| is) (?:(?:fully )?contained|under control))$/,'')
    .replace(/ (?:and )?nothing (?:else|more)$/,'')
    .replace(/^(?:a |an )?/,'')
    .replace(/^very (?=small |tiny |slight |slow )/,'');
  if(/^(?:small|slow|minor|tiny|little|slight) (?:leak|drip) (?:fully |completely )?contained$/.test(description)) return true;
  return /^(?:(?:small|slow|minor|tiny|little|slight) )?(?:(?:(?:fully|completely) )?contained(?: (?:drip|leak))?|(?:drip|dripping|drips) (?:in|into) (?:a |the |my )?(?:bucket|bowl|pan))$/.test(description)
    || /^(?:small|slow|minor|tiny|little|slight) drip$/.test(description);
}

// Keep the pause until the polarity has been determined. A negative
// answer followed by a symptom cannot be an absence-of-symptoms report.
export function leakReply(raw:string){
  const line=raw.toLowerCase().trim().replace(/^(?:(?:well|um+|oh|uh+)[, ]+)+/,'');
  if(/^no\s*[,;:.!…—–-]+\s*(?:(?:still|more|keeps?|it is|it's|it’s)\s+)*(?:leak(?:ing|s)?|drip(?:ping|s)?)\b/.test(line)) return 'ongoing';
  if(/^no\s+(?:leaking|dripping)(?:\s+(?:now|any ?more))?[.!?]*$/.test(line)) return 'unclear';
}

export function resolved(text:string){
  if(leakReply(text)) return false;
  const reply=text.replace(/^(?:yes|yeah|yep|yup|no(?= (?:it|the|no)\b)) /,'').replace(/ (?:now|any ?more|any longer|at all)$/,'');
  if(/^(?:no (?:more (?:dripping|leaking)|(?:more )?(?:leaks?|drips?))|(?:it|the (?:kitchen )?sink)(?:(?:'s| is) (?:not|no longer)| isn't) (?:leaking|dripping)|(?:it|the (?:kitchen )?sink) (?:doesn't|does not) (?:leak|drip))$/.test(reply)) return true;
  if(/^no /.test(text)) return false;
  if(/^(?:the )?(?:leak|drip|leaking|dripping) (?:is|has) (?:completely )?(?:gone|stopped|disappeared)$/.test(reply)) return true;
  if(/^(?:there(?:'s| is)|i see) no (?:more |further )?(?:dripping|leaking|leak|drip)$/.test(reply))return true;
  if(/^(?:(?:it|the (?:kitchen )?sink) (?:has )?stopped (?:leaking|dripping)|(?:there(?:'s| is) )?no (?:more )?(?:water|leak) (?:under|beneath) (?:the |my )?(?:kitchen )?sink)$/.test(reply)) return true;
  return /^(?:(?:it|the (?:leak|sink|kitchen sink|problem|issue))(?: is|'s| has been) )?(?:all |completely )?(?:fixed|resolved|repaired)$/.test(reply)
    || /^(?:the )?leak is fixed (?:and )?no more water on (?:the )?floor$/.test(reply);
}

export function workFinished(text:string){
  const rest=text.replace(/^(?:yes|yeah|yep|yup) /,'')
    .replace(/ (?:earlier today|this morning|this afternoon|today|now)$/,'')
    .replace(/ (is|are|has been) now /,' $1 ');
  if(/^(?:i|we)(?:'ve| have)? (?:just )?(?:taken care of|sorted out|took care of) (?:it|(?:the |this )?(?:leak|repair|job|(?:kitchen )?sink))$/.test(rest)) return true;
  if(/^(?:it|everything|the (?:repair|job|leak|sink))(?:'s| is| has been) (?:all )?sorted(?: out)?$/.test(rest)) return true;
  if(/^(?:(?:the |this )?(?:work|job|repair|leak|(?:kitchen )?(?:sink|tap|faucet))|everything) (?:is|has been) (?:all )?(?:fixed|done|complete|completed|finished|resolved|taken care of|repaired)$/.test(rest)) return true;
  if(/^(?:the |all )?repairs (?:are|have been) (?:all )?(?:complete|completed|finished|done)$/.test(rest)) return true;
  if(/^(?:i|we)(?:'ve| have)? (?:just )?finished up$/.test(rest)) return true;
  if(/^(?:i(?:'m| am)|we(?:'re| are)) (?:all )?(?:done|finished) with (?:the |this )?(?:job|repair|work)$/.test(rest)) return true;
  return /^(?:(?:the )?(?:repair|work|job|it|everything|(?:kitchen )?sink|leak|tap|faucet)(?:'s| is| has been) )?(?:all )?(?:done|fixed|finished|completed|complete)$/.test(rest)
    || /^(?:i|we)(?:'ve| have)? (?:just )?(?:finished|completed|fixed|repaired) (?:it|(?:the )?(?:work|job|repair|leak|(?:kitchen )?(?:sink|tap|faucet)))$/.test(rest);
}

// Normalize the command but retain any trailing amount or condition for
// independent validation. "No" can only introduce an explicit rejection.
export function ownerCommand(text:string){
  return text.replace(/^(?:yes|yeah|yep|yup|sure|ok|okay|certainly|actually|instead) /,'')
    .replace(/^(?:(?:(?:the |this |that )?quote (?:is )?|(?:that|this|it)(?:'s| is) ))?(approved|declined|rejected)(?= please$|$)/,(_,word:string)=>word==='approved'?'approve':'decline')
    .replace(/^i(?:'ll| will) (?:go ahead and )?(?=approve\b|decline\b|reject\b)/,'')
    .replace(/^(?:you can|you may|you have my permission to) (?:go ahead and )?(?=approve\b|decline\b|reject\b)/,'')
    .replace(/^i(?:'m| am) (approving|declining|rejecting)(?= |$)/,(_,word:string)=>word==='approving'?'approve':'decline')
    .replace(/^no (?=(?:please )?(?:i )?(?:reject|decline)\b)/,'')
    .replace(/^(?:please )?(?:i(?:'d| would) like (?:you )?to |i want (?:you )?to |go ahead and )?(?:please )?(?:i )?(?=approve\b|reject\b|decline\b)/,'')
    .replace(/ please$/,'')
    .replace(/^(approve|reject|decline) (?:(?:this|that|the) (?:amount|price|total|estimate|repair)|this)$/,'$1 it');
}
