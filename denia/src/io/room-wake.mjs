const boolean={type:'boolean'};
const int=(minimum,maximum)=>({type:'integer',minimum,maximum});
const group=(properties,required=[])=>({type:'object',additionalProperties:false,properties,required});
const strings=(maxItems,maxLength,pattern)=>({type:'array',minItems:0,maxItems,
  items:{type:'string',minLength:1,maxLength,...(pattern?{pattern}:{})}});
export const throughSeq=int(0,Number.MAX_SAFE_INTEGER);
export const roomWake=group({
  mode:{type:'string',maxLength:6,enum:['active','diving']},infinite:boolean,
  sleepMs:int(1000,366*86400000),sleepUntil:{type:'string',maxLength:35},
  batchWindowMs:int(0,30000),
  triggers:group({atMention:boolean,nameMention:boolean,anyMessage:boolean,question:boolean,poke:boolean,
    probability:{type:'number',minimum:0,maximum:1},keywords:strings(20,50),
    speakerIds:strings(20,64,'^[a-zA-Z0-9_-]+$')}),
});
export const wakePatch=group({config:roomWake,throughSeq},['config']);
