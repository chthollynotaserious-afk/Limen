import {office} from '../../io/office.mjs';
import {extname} from 'node:path';
import {convert} from './process.mjs';

export async function documentText({name,buffer},config,signal) {
  const ext=extname(name).toLowerCase();
  if (ext==='.pdf' && config.pdf && buffer.toString('ascii',0,5)==='%PDF-') {
    return (await convert('pdftotext',['-f','1','-l','20','-enc','UTF-8','-','-'],buffer,signal)).toString('utf8');
  }
  if (!config.documents) throw Error('DOCUMENTS_DISABLED');
  if (['.docx','.pptx','.xlsx'].includes(ext)) return office(buffer,ext);
  if (!['.txt','.md','.csv','.tsv','.json','.log','.srt','.vtt'].includes(ext) || buffer.includes(0)) {
    throw Error('DOCUMENT_UNSUPPORTED');
  }
  return new TextDecoder('utf-8',{fatal:true}).decode(buffer);
}
