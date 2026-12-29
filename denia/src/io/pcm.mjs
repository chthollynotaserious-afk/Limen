// Canonical mono 16 kHz, 16-bit little-endian, at most 60 s for a call.
export function pcm16(buffer,limit=60) {
  if (!Buffer.isBuffer(buffer) || buffer.length<=44 || buffer.length>limit*32000+44 || buffer.length%2 ||
      buffer.toString('ascii',0,4)!=='RIFF' || buffer.toString('ascii',8,16)!=='WAVEfmt ' ||
      buffer.readUInt32LE(4)!==buffer.length-8 || buffer.readUInt32LE(16)!==16 ||
      buffer.readUInt16LE(20)!==1 || buffer.readUInt16LE(22)!==1 || buffer.readUInt32LE(24)!==16000 ||
      buffer.readUInt32LE(28)!==32000 || buffer.readUInt16LE(32)!==2 || buffer.readUInt16LE(34)!==16 ||
      buffer.toString('ascii',36,40)!=='data' || buffer.readUInt32LE(40)!==buffer.length-44) throw Error('BAD_AUDIO');
  return buffer.subarray(44);
}
export function wav(pcm,rate=16000) {
  if (!Buffer.isBuffer(pcm)||!pcm.length||pcm.length%2||pcm.length>8388564||
    !Number.isInteger(rate)||rate<8000||rate>48000) throw Error('BAD_AUDIO');
  const b=Buffer.alloc(44);
  b.write('RIFF');b.writeUInt32LE(pcm.length+36,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);
  b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(rate,24);b.writeUInt32LE(2*rate,28);
  b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(pcm.length,40);
  return Buffer.concat([b,pcm]);
}
