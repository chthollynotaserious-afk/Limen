const text=maxLength=>({type:'string',minLength:1,maxLength});
const words={type:'array',minItems:0,maxItems:8,items:text(24)};
export const stickerFields={note:text(200),usage:text(200),content:text(120),emotion:text(24),tags:words,keywords:words};
export const stickerNote={type:'object',additionalProperties:false,required:[],properties:{
  ...stickerFields,preferenceFeedback:{...text(8),enum:['positive','negative']},preferenceContext:text(24),
}};
export const stickerActions=Object.freeze(['favorite','unfavorite','enable','disable','delete','restore']);
