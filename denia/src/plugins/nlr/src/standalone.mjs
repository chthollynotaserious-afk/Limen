// Packaged with the plugin so a clean install never depends on a mutable
// model prompt or rule file in the working directory.
export const prompt=Object.freeze({
  system:'你只负责压缩中文回复里的客套话。保留原文的事实、人称、否定、数量、时间、约定和问句。不要回答原文的问题，不添加建议。只输出修订后的原文。拿不准就原样输出。',
  userTemplate:'可检查的措辞 {{hints}}\n待润色原文\n{{text}}',
});

export const rules={
  version:'standalone-1.0',
  threshold:1,
  sceneFactors:{formula:{learning:.35,serious:.35},over_explanation:{learning:.25,serious:.25}},
  protect:[
    {id:'media',pattern:'\\[CQ:|\\[SILENT\\]|\\[表情|\\[语音|\\[图片',reason:'通道标记'},
    {id:'command',pattern:'(?:^|\\s)/[a-zA-Z]|^\\s*[{[]',reason:'命令或结构化数据'},
    {id:'quote',pattern:'[「」“”《》]|^\\s*>|原话|字面意思|不要改写',reason:'引用'},
    {id:'irony',pattern:'反讽|才怪|呵呵|阴阳怪气',reason:'语气敏感'},
    {id:'units',pattern:'(?:密码|口令|验证码|令牌|密钥)',reason:'敏感内容'},
  ],
  rules:[
    {id:'summary',category:'formula',pattern:'(?:综上所述|总的来说|总体而言|简而言之)[，,：:]',
      weight:1,position:'sentence_start',action:'delete',requiresMore:true},
    {id:'opening',category:'formula',pattern:'(?:当然可以|没问题|好的收到)[！!，,。]',
      weight:1,position:'start',action:'delete',requiresMore:true},
    {id:'writeup',category:'formula',pattern:'(?:值得一提的是|需要注意的是|需要指出的是)[，,：:]',
      weight:1,position:'sentence_start',action:'delete',requiresMore:true},
    {id:'echo',category:'formula',pattern:'(?:正如你所说的|正如你所说|就像你刚才说的)[，,：:]',
      weight:1,position:'start',action:'delete',requiresMore:true},
    {id:'filler',category:'formula',pattern:'(?:从某种程度上来说|在一定程度上来说|换句话来说)[，,]',
      weight:1,position:'sentence_start',action:'delete',requiresMore:true},
    {id:'help',category:'over_explanation',pattern:'(?:如果你还有其他问题|如果你还有任何问题|希望以上(?:信息|内容)能对你有所帮助)',
      weight:1.1,action:'rephrase'},
    {id:'service',category:'formula',pattern:'(?:很高兴为你解答|我很乐意为你提供帮助|感谢你的提问|根据你提供的信息)',
      weight:1.1,action:'rephrase'},
    {id:'abstract',category:'over_explanation',pattern:'(?:从这个角度来看|这意味着我们可以|在这个过程中|从本质上讲)',
      weight:.65,action:'rephrase'},
    {id:'offer',category:'formula',pattern:'(?:有需要随时告诉我|请随时告诉我|欢迎随时向我提问)',
      weight:.7,action:'rephrase',frequency:{minCount:2,factor:2}},
    {id:'understand',category:'empathy',pattern:'(?:我能理解你的感受|我理解你的心情|我完全理解)',
      weight:.45,action:'observe'},
  ],
};
