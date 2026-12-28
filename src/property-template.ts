import { isAlias, isCollection, isMap, isScalar, parseDocument, visit } from 'yaml';
import { LOCAL_FIELDS, LOCAL_PROPERTY_NAMES, type LocalField, type LocalProperties } from './companion-protocol';
import { readLocalProperties, withNamedLocalProperties } from './local-properties';

export interface PropertyBinding { key:string; names:string[]; field?:LocalField; }
const token=/\{\{([a-z_]+)\}\}/g;
const localName=(name:string)=>name.startsWith('local_');
const body=(template:string)=>template.replace(/^\uFEFF?---\r?\n/,'').replace(/\r?\n---[ \t]*(?:\r?\n)?$/,'');
const readDocValue=(doc:ReturnType<typeof parseDocument>,key:string):unknown=>{
    const node:unknown=doc.get(key,true);
    if(isCollection(node))return node.toJSON();
    if(isScalar(node))return node.value;
    return node;
};
const isEmptyPropertyValue=(value:unknown):boolean=>value===undefined||value===null||value===''||(Array.isArray(value)&&value.length===0);
export function propertyBindings(template:string):PropertyBinding[] {
    if(!template.trim()||!template.includes('{{local_'))return [];
    const tokens:string[]=[];
    const prepared=body(template).replace(token,whole=>`CLIP2MDPROPERTYTOKEN${tokens.push(whole)-1}X`);
    const doc=parseDocument(prepared);
    if(doc.errors.length||!isMap(doc.contents))throw new Error('笔记属性模板 YAML 无效，请先修复后再开启来源属性');
    const result:PropertyBinding[]=[];
    for(const pair of doc.contents.items) {
        if(!isScalar(pair.key)||!isScalar(pair.value)||typeof pair.value.value!=='string')continue;
        const value=pair.value.value.replace(/CLIP2MDPROPERTYTOKEN(\d+)X/g,(_,index:string)=>tokens[Number(index)]);
        const names=[...value.matchAll(token)].map(match=>match[1]).filter(localName);
        if(!names.length)continue;
        const exact=/^\{\{local_([a-z_]+)\}\}$/.exec(value.trim())?.[1];
        result.push({key:String(pair.key.value),names,field:LOCAL_FIELDS.find(field=>field===exact)});
    }
    return result;
}
const sourceBindings=(template:string)=>propertyBindings(template).filter(binding=>binding.field&&!['url','task_id'].includes(binding.key));
export const sourcePropertyKeys=(template:string)=>sourceBindings(template).map(binding=>binding.key);
export function readSourceProperties(content:string,template:string):LocalProperties {
    const result=readLocalProperties(content),match=/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(content);
    const doc=parseDocument(match?.[1]||'');
    if(doc.errors.length)throw new Error('笔记属性 YAML 无效');
    for(const {key,field} of sourceBindings(template))if(field&&doc.has(key)) {
        const value=readDocValue(doc,key);
        if(!isEmptyPropertyValue(value))(result as Record<string,unknown>)[field]=value;
    }
    return result;
}
const OPTIONAL_LOCAL_FIELDS = new Set<LocalField>([
    'account_name',
    'original_author',
    'reprint_source',
]);
export function withSourcePropertyTemplate(template:string):string {
    if(!/^\uFEFF?---\r?\n[\s\S]*\r?\n---[ \t]*(?:\r?\n)?$/.test(template))throw new Error('笔记属性模板需使用完整 YAML 边界');
    const bindings=propertyBindings(template);
    const names=new Set(bindings.flatMap(binding=>binding.names));
    const prepared=body(template).replace(token,'VALUE');
    const doc=parseDocument(prepared);
    if(doc.errors.length||!isMap(doc.contents)||doc.contents.flow)throw new Error('笔记属性模板需使用有效的分行 YAML');
    const lines=LOCAL_FIELDS.filter(field=>!OPTIONAL_LOCAL_FIELDS.has(field)&&!names.has(`local_${field}`)&&!doc.has(LOCAL_PROPERTY_NAMES[field]))
        .map(field=>`${JSON.stringify(LOCAL_PROPERTY_NAMES[field])}: {{local_${field}}}`);
    return lines.length?template.replace(/\r?\n---[ \t]*(\r?\n)?$/,(_whole,tail:string)=>`\n${lines.join('\n')}\n---${tail||''}`):template;
}
export function withSourceNotePropertyTemplate(template:string):string {
    if(!/^\uFEFF?---\r?\n[\s\S]*\r?\n---[ \t]*(?:\r?\n)?$/.test(template))throw new Error('笔记属性模板需使用完整 YAML 边界');
    const bindings=propertyBindings(template);
    const names=new Set(bindings.flatMap(binding=>binding.names));
    const prepared=body(template).replace(token,'VALUE');
    const doc=parseDocument(prepared);
    if(doc.errors.length||!isMap(doc.contents)||doc.contents.flow)throw new Error('笔记属性模板需使用有效的分行 YAML');
    if(names.has('local_source_note')||doc.has(LOCAL_PROPERTY_NAMES.source_note))return template;
    const line=`${JSON.stringify(LOCAL_PROPERTY_NAMES.source_note)}: {{local_source_note}}`;
    return template.replace(/\r?\n---[ \t]*(\r?\n)?$/,(_whole,tail:string)=>`\n${line}\n---${tail||''}`);
}
export function applySourceProperties(content:string,template:string,incoming:LocalProperties,previous:LocalProperties,replace=false):{content:string;preserved:LocalField[]} {
    const bindings=sourceBindings(template),legacy=readLocalProperties(content);
    const match=/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(content);
    const doc=parseDocument(match?.[1]||'');
    if(doc.errors.length)throw new Error('笔记属性 YAML 无效，已保留原文件');
    const fields=new Map<string,unknown>(),preserved:LocalField[]=[];
    for(const {key,field} of bindings) {
        if(!field)continue;
        const has=doc.has(key),raw=has?readDocValue(doc,key):undefined;
        const current=(isEmptyPropertyValue(raw)||!has)&&legacy[field]!==undefined?legacy[field]:raw;
        if(incoming[field]===undefined){if(has||current!==undefined)fields.set(key,current);continue;}
        const empty=isEmptyPropertyValue(current);
        const deleted=!has&&legacy[field]===undefined&&previous[field]!==undefined;
        const edited=(!empty||previous[field]!==undefined)&&JSON.stringify(current)!==JSON.stringify(previous[field])&&JSON.stringify(current)!==JSON.stringify(incoming[field]);
        if(!replace&&(deleted||edited)) {
            preserved.push(field);if(has||current!==undefined)fields.set(key,current);
        } else fields.set(key,incoming[field]);
    }
    return {content:withNamedLocalProperties(content,Object.fromEntries(fields),bindings.map(binding=>binding.key)),preserved:[...new Set(preserved)]};
}
function normalizeCalendarDate(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/.exec(value.trim());
    if (!match) return null;
    const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
    if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() + 1 !== month || probe.getUTCDate() !== day) return null;
    return `${match[1]}-${match[2]}-${match[3]}`;
}
/** Fill an existing empty frontmatter `date` from `local_source_date` without overwriting non-empty values. */
export function backfillEmptyNoteDate(content: string, sourceDate: unknown): string {
    const normalized = normalizeCalendarDate(sourceDate);
    if (!normalized) return content;
    const match = /^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/.exec(content);
    if (!match) return content;
    const doc = parseDocument(match[2]);
    if (doc.errors.length || !isMap(doc.contents) || doc.contents.flow) return content;
    if (!doc.has('date')) return content;
    const current = readDocValue(doc, 'date');
    if (!isEmptyPropertyValue(current)) return content;
    doc.set('date', normalized);
    return match[1] + doc.toString({ lineWidth: 0 }).trimEnd() + match[3] + content.slice(match[0].length);
}
/** Resolve local scalars structurally so strings, numbers and lists remain valid YAML. */
export function renderLocalPropertyValues(template:string,values:Record<string,unknown>,render:(value:string)=>string):string {
    const bindings=propertyBindings(template);
    if(!bindings.length)return render(template);
    const markers=new Map<string,string>();
    const masked=template.replace(token,(whole,name:string)=>{
        if(!localName(name))return whole;
        const marker=`CLIP2MDLOCALSCALAR${markers.size}X`;markers.set(marker,name);return marker;
    });
    const rendered=render(masked),match=/^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n)?)$/.exec(rendered);
    if(!match)throw new Error('笔记属性模板需使用完整 YAML 边界');
    const doc=parseDocument(match[2]);
    if(doc.errors.length||!isMap(doc.contents))throw new Error('笔记属性模板 YAML 无效');
    visit(doc,(_key,node)=>{if(isAlias(node))throw new Error('来源属性模板暂不支持 YAML 别名');});
    for(const binding of bindings) {
        const pair=doc.contents.items.find(pair=>isScalar(pair.key)&&pair.key.value===binding.key);
        if(!pair||!isScalar(pair.value)||typeof pair.value.value!=='string')continue;
        const exact=markers.get(pair.value.value);
        if(exact)doc.set(binding.key,values[exact]??(exact==='local_assets'?[]:null));
        else pair.value.value=pair.value.value.replace(/CLIP2MDLOCALSCALAR\d+X/g,marker=>{
            const value=values[markers.get(marker)!];return value===undefined?'':typeof value==='string'?value:JSON.stringify(value)??'';
        });
    }
    return match[1]+doc.toString({lineWidth:0}).trimEnd()+match[3];
}
