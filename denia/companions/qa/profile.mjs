import fs from 'node:fs';
import path from 'node:path';

const dir=process.env.DENIA_QA_DIR;
if (!dir || dir!==process.env.HOME || dir!==process.env.TMPDIR ||
    process.env.DENIA_HOME!==path.join(dir,'data') || fs.existsSync(path.join(dir,'data')) ||
    !process.env.DENIA_QA_REPORT) throw Error('Run node companions/qa/run.mjs from the denia source directory');
export const save=process.env.DENIA_QA_REPORT;
export const home=process.env.DENIA_HOME;
