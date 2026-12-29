// All path-dependent modules must be loaded after selecting this process's home.
import {selectLimen} from './src/limen.mjs';

process.umask(0o077);
if (process.argv.length===3 && ['--help','-h'].includes(process.argv[2])) {
  console.log(`Limen · 本机角色与对话
node limen.mjs [--role <名称>] [--workbench | --serve | --offline]
  --role         打开独立档案，首次运行创建空白角色。默认 local。
  --workbench    启动本机工作台。非交互终端需提供 LIMEN_ADMIN_TOKEN。
  --serve        与 --workbench 使用相同的本机管理端口策略。
  --offline      打开独立沙盒，不加载模型。
  --endpoint <回环 HTTP 完整地址> --name <模型名>   为当前角色保存本机模型设置。
  --server <绝对路径> --gguf <文件名>              仅本次运行托管本机模型。
数据根为 LIMEN_HOME 或 ~/.limen。启动后可用 /role show、/memory 或 /exit。`);
} else try {
  const profile=selectLimen();
  const {launch}=await import('./src/launch.mjs');
  await launch(profile);
} catch (error) {
  const code=/^LIMEN_[A-Z_]+$/.test(error.message)?error.message:'LIMEN_START_FAILED';
  process.stderr.write(code+'\n');
  process.exitCode=1;
}
