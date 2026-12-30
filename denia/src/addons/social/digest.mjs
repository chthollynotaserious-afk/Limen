// The digest stores cursors only, never a second copy of old conversations.
// Excerpts disappear as soon as the room discards the supporting messages.
function pending(data,from,through) {
  const answered=new Set(data.messages.filter(m=>m.isSelf).map(m=>m.forEvent));
  return data.messages.filter(m=>!m.isSelf && m.seq>Math.max(data.closedAt??0,from) &&
    m.seq<=through && !answered.has(m.messageId));
}

export function flushDigest(data,at) {
  const from=data.digest?.through??data.closedAt??0;
  const rows=pending(data,from,data.seq);
  if (!rows.length) return 0;
  data.digest={from,through:data.seq,at};
  return rows.length;
}

export function conversationDigest(data) {
  const pendingCount=pending(data,data.digest?.through??0,data.seq).length;
  const {at,from,through}=data.digest??{};
  if (!at) return {pending:pendingCount,count:0};
  const rows=pending(data,from,through);
  if (!rows.length) return {pending:pendingCount,count:0};
  const speakers=new Map();
  for (const row of rows) {
    const key=row.userId;
    speakers.set(key,{speaker:key,count:(speakers.get(key)?.count??0)+1,last:row.seq,excerpt:row.text.slice(0,112)});
  }
  return {pending:pendingCount,at,through,count:rows.length,members:speakers.size,
    excerpts:[...speakers.values()].sort((a,b)=>b.last-a.last).slice(0,6)};
}
