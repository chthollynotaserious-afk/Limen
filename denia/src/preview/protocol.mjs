import {limenRole} from '../limen.mjs';
import {safeText} from '../sensitive.js';
import {loopback} from '../model.mjs';

const schema={
  state:[], probe:['endpoint','name'], create:['role','persona','model'], switch:['role'],
  model:['role','model'], persona:['role','persona','revision'], session:['role'],
  settings:['role','recall','rest'], remember:['role','text','requestId'],
  edit:['role','id','revision','text'], remove:['role','id','revision'],
  undo:['role','id','revision'], chat:['role','session','requestId','text'],
  cancel:['role','session','requestId'],
};
const record=value=>value!==null && typeof value==='object' && !Array.isArray(value);
function requireValid(ok,code='BAD_REQUEST') {if (!ok) throw Error(code);}
function text(value,max,empty=false) {
  requireValid(typeof value==='string' && (empty || value.trim()) && value.length<=max &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value) && safeText(value)===value,'TEXT_INVALID');
  return value.trim();
}

export function modelSpec(value) {
  requireValid(record(value) && Object.keys(value).every(k=>k==='name'||k==='endpoint'),'MODEL_INVALID');
  const {endpoint,name}=value;
  requireValid(typeof endpoint==='string' && endpoint.length<=2048 &&
    /^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/[A-Za-z0-9_~-][A-Za-z0-9._~/-]*$/.test(endpoint) &&
    !endpoint.split('/').some(segment=>segment==='.' || segment==='..') &&
    !/[?#]/.test(endpoint) && typeof name==='string' && !!name.trim() && name.length<=128 &&
    !/[\x00-\x1f\x7f]/.test(name) && safeText(name)===name && safeText(endpoint)===endpoint,'MODEL_INVALID');
  try {return {endpoint:loopback(endpoint,'http:'),name:name.trim()};}
  catch {throw Error('MODEL_INVALID');}
}

export function validate(action,input) {
  requireValid(Object.hasOwn(schema,action) && record(input));
  const fields=schema[action];
  requireValid(Object.keys(input).every(k=>fields.includes(k)));
  if (action==='settings') {
    requireValid(['recall','rest'].some(k=>k in input));
    for (const k of ['recall','rest']) if (k in input) requireValid(typeof input[k]==='boolean');
  } else {
    requireValid(fields.every(k=>Object.hasOwn(input,k)));
  }
  if (action==='probe') return modelSpec(input);
  const body={...input};
  if ('role' in body) body.role=limenRole(body.role);
  if ('model' in body && body.model!==null) body.model=modelSpec(body.model);
  if ('persona' in body) body.persona=text(body.persona,1000,true);
  if ('revision' in body) requireValid(Number.isSafeInteger(body.revision) && body.revision>=0);
  for (const k of ['requestId','id']) if (k in body)
    requireValid(typeof body[k]==='string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(body[k]));
  if ('text' in body) body.text=text(body.text,action==='chat'?8192:500);
  if ('session' in body) {
    requireValid(typeof body.session==='string' && /^[\p{L}\p{N}_-]{1,40}$/u.test(body.session));
  }
  if (action==='chat') {
    requireValid(!body.text.startsWith('/'),'COMMAND_DENIED');
  }
  return body;
}

// Only stable codes leave the backend. Provider bodies, URLs and stack traces stay out.
const errors={
  BAD_REQUEST:[400,'请求格式有误，请刷新后重试。'],
  TEXT_INVALID:[400,'请检查文字长度、特殊字符和可能的敏感内容。'],
  COMMAND_DENIED:[400,'对话框只发送普通文字。要保存一件事，请输入「记住：」和内容。'],
  LIMEN_ROLE_INVALID:[400,'名字需为 1 至 40 个字母、汉字或数字，中间可用短横线和下划线。请避开保留名。'],
  ROLE_EXISTS:[409,'这个名字已使用，请换一个或切换到已有角色。'],
  ROLE_MISSING:[409,'没有找到这个角色，请刷新角色列表。'],
  ROLE_CHANGED:[409,'角色已切换。请先同步，再回到原角色核对结果。'],
  SESSION_CHANGED:[409,'对话已切换，请在新对话里重新输入。'],
  CHAT_CANCELLED:[409,'已停止等待。本轮未保存，可以重试。'],
  ROLE_STALE:[409,'性情已变更，请重新打开后再修改。'],
  ROLE_SILENT:[409,'这一次，TA 选择了沉默。'],
  ROLE_RESTING:[409,'角色正在休息，请先唤醒。'],
  SESSION_LIMIT:[409,'当前会话数已达上限。请先在本机工作台归档旧会话。'],
  MEMORY_INVALID:[400,'记忆内容或版本无效，请输入 1 至 500 个字。'],
  MEMORY_ROLE_MISMATCH:[409,'角色已切换，这条记忆未修改。'],
  MEMORY_STALE:[409,'这条记忆已被修改，请重新打开再编辑。'],
  MEMORY_DELETED:[409,'这条记忆已删除，无法保存。'],
  MEMORY_UNDO_EXPIRED:[409,'已超过 30 秒，无法撤销。'],
  MEMORY_REQUEST_CONFLICT:[409,'这次保存的内容已经变化，请核对当前记录。'],
  DUPLICATE_EVENT:[409,'同一消息编号已用于其他内容，请先核实。'],
  MODEL_INVALID:[400,'填写含端口和路径的本机 HTTP 地址及模型名称。地址只支持 127.0.0.1 或 [::1]，请勿附加密钥。'],
  MODEL_UNTESTED:[409,'请重新试连所选的服务与模型。'],
  MODEL_UNCONFIGURED:[409,'尚未配置模型。请在「机枢」试连并保存。'],
  MODEL_TIMEOUT:[504,'等待模型超时，请检查本机服务后手动重试。'],
  MODEL_NETWORK:[502,'无法连接本机模型，请检查服务是否启动、地址和端口是否正确。'],
  MODEL_RESPONSE:[502,'模型未返回有效的对话内容，请检查接口格式。'],
  MODEL_TRUNCATED:[502,'模型回复超出长度限制，未保存本轮对话。'],
  MODEL_EMPTY:[502,'模型没有返回可用的文字回复。'],
  LIMEN_PROFILE_MISMATCH:[409,'档案与角色不匹配，已停止读取。'],
  LIMEN_UNSAFE_PATH:[409,'此档案包含不支持的链接或文件。'],
  DENIA_HOME_BUSY:[409,'该角色正在其他窗口使用，请关闭后重试。'],
  PROFILE_STOPPED:[503,'角色进程已结束，请刷新后重试。消息不会自动重发。'],
  TURN_REJECTED:[503,'请求过多，请稍后手动重试。'],
  PREVIEW_FAILED:[500,'本次操作未能确认，请刷新后检查。'],
};
export function failure(code) {
  const status=/^MODEL_HTTP_([45]\d\d)$/.exec(code);
  if (status) return [502,{error:code,message:'本机模型返回 HTTP '+status[1]+'，请检查接口、权限和模型名称。'}];
  if (!Object.hasOwn(errors,code)) code='PREVIEW_FAILED';
  const [http,message]=errors[code];
  return [http,{error:code,message}];
}
