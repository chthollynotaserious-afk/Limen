import {safeText} from '../sensitive.js';
const object=v=>v && typeof v==='object' && !Array.isArray(v);
function validField(field,value) {
  switch (field.type) {
    case 'object':return validate(field,value);
    case 'string':return typeof value==='string' && value.trim().length>0 && value.length<=field.maxLength &&
      !/[\u0000-\u001f\u007f]/u.test(value) && value===safeText(value) &&
      (!field.enum || field.enum.includes(value)) && (!field.pattern || new RegExp(field.pattern,'u').test(value));
    case 'boolean':return typeof value==='boolean';
    case 'number':return Number.isFinite(value) && value>=field.minimum && value<=field.maximum;
    case 'integer':return Number.isInteger(value) && value>=field.minimum && value<=field.maximum;
    case 'array':return Array.isArray(value) && value.length>=field.minItems && value.length<=field.maxItems &&
      value.every(item=>validField(field.items,item));
    default:return false;
  }
}
export function validate(schema,args) {
  return object(args) && schema.required.every(k=>Object.hasOwn(args,k)) &&
    Object.entries(args).every(([key,v])=>Object.hasOwn(schema.properties,key)&&validField(schema.properties[key],v));
}
