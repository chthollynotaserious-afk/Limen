import {convert} from '../../io/convert.mjs';
export {convert};

// The cache wraps a bounded stdin stream to support seekable MP4 indexes.
// Only the child can access the transient cache. No file: or URL protocols.
export const inputArgs=['-threads','1','-protocol_whitelist','cache,pipe',
  '-max_alloc','67108864','-max_pixels','24000000',
  '-format_whitelist','gif,webp_pipe,webp_anim,avi,ogg,wav,mp3,flac,aac,amr,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
  '-read_ahead_limit','8388608','-i','cache:pipe:0'];
export const ffmpeg=['-nostdin','-loglevel','error','-filter_threads','1','-noautorotate',...inputArgs];
export const toAudio=(buffer,signal)=>convert('ffmpeg',[...ffmpeg,'-vn','-t','90','-ac','1','-ar','16000',
  '-threads','1','-f','wav','pipe:1'],buffer,signal,3200000);
export const toFrames=(buffer,signal)=>convert('ffmpeg',[...ffmpeg,'-an','-t','60','-vf',
  'fps=1/5:round=up,scale=320:240:force_original_aspect_ratio=decrease,pad=320:240:(ow-iw)/2:(oh-ih)/2,tile=3x2','-frames:v','1','-threads','1','-c:v','mjpeg','-f','image2pipe','pipe:1'],
  buffer,signal,2400000);
