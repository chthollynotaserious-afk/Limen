export async function readJsonBody(req,max=65536) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type']??'') ||
      (req.headers['content-encoding'] && req.headers['content-encoding']!=='identity')) throw Error('CONTENT_TYPE');
  const length=Number(req.headers['content-length']);
  if (length>max) throw Error('BODY_LIMIT');
  let size=0;
  const parts=[];
  for await (const bytes of req) {
    size+=bytes.length;
    if (size>max) throw Error('BODY_LIMIT');
    parts.push(bytes);
  }
  const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts,size)));
  if (!data || Array.isArray(data) || typeof data!=='object') throw Error('BODY_INVALID');
  return data;
}
