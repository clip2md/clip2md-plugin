import { parseDocument, isMap, isScalar } from "yaml";
import { propertyBindings } from "./property-template";

/**
 * Pure cloud sync builds retain only passive YAML/token preservation for existing notes.
 * No local clipping UI, media renderer, transcript linker, or companion runtime is bundled.
 */
export const LOCAL_VARIABLES: Record<string, string> = {};
export const LOCAL_VARIABLE_DESCRIPTIONS: Record<string, string> = {};
export const LOCAL_BODY_VARIABLES: string[] = [];
export function desktopTokens(template: string): string[] {
  return [...new Set([...template.matchAll(/\{\{([a-z_]+)\}\}/g)].map(match => match[1]).filter(name => name.startsWith("local_")))];
}
function strip(template: string): string {
  return template.replace(/\{\{([a-z_]+)\}\}/g, (token, name: string) => name.startsWith("local_") ? "" : token);
}
export function removeDesktopTokens(template: string, yaml = false): string {
  if (!yaml || !desktopTokens(template).length) return strip(template);
  const match = /^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---[ \t]*)([\s\S]*)$/.exec(template);
  if (!match) throw new Error("属性模板无法安全解析，请先修复 YAML");
  const placeholders: string[] = [];
  const prepared = match[2].replace(/\{\{[a-z_]+\}\}/g, token => {
    const index = placeholders.push(token) - 1;
    return `CLIP2MDTEMPLATEPLACEHOLDER${index}X`;
  });
  const restore = (text: string) => text.replace(/CLIP2MDTEMPLATEPLACEHOLDER(\d+)X/g, (_, index: string) => placeholders[Number(index)]);
  const doc = parseDocument(prepared);
  if (doc.errors.length || !isMap(doc.contents)) throw new Error("属性模板无法安全解析，请先修复 YAML");
  for (const pair of [...doc.contents.items]) {
    if (!isScalar(pair.value) || typeof pair.value.value !== "string") continue;
    const value = restore(pair.value.value);
    if (!desktopTokens(value).length) continue;
    if (!strip(value).trim()) doc.contents.items.splice(doc.contents.items.indexOf(pair), 1);
    else pair.value.value = strip(value);
  }
  return `${match[1]}${restore(doc.toString({ lineWidth: 0 })).trimEnd()}${match[3]}${strip(match[4])}`;
}
export const renderLocalMedia = (_name: string, _value: unknown): string => "";
export const renderLocalSourceNote = (_value: unknown): string => "";
export const renderLocalToken = (_name: string, _taskId: number, _index: number, value: string): string => value;
export const renderLocalTranscript = (value: unknown, _media: unknown): string => typeof value === "string" ? value : "";
export function preserveLocalTemplateValues(before: string, after: string, taskId: number, values: Record<string, unknown> = {}, propertyTemplate = ""): string {
  const pattern = new RegExp(`<!-- clip2md-local-variable:v1:(${taskId}:([a-z_]+):\\d+) -->([\\s\\S]*?)<!-- /clip2md-local-variable:\\1 -->`, "g");
  const old = [...before.matchAll(pattern)], incoming = [...after.matchAll(pattern)];
  if (new Set(old.map(m => m[1])).size !== old.length) throw new Error("本地字段标记重复，已保留笔记");
  for (const prior of old) if (values[prior[2]] === undefined) {
    const target = incoming.find(m => m[1] === prior[1]);
    if (target) after = after.replace(target[0], () => prior[0]);
  }
  const header = /^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/;
  const prior = header.exec(before), next = header.exec(after);
  if (prior && next && desktopTokens(propertyTemplate).length) {
    const oldDoc = parseDocument(prior[2]), nextDoc = parseDocument(next[2]);
    if (oldDoc.errors.length || nextDoc.errors.length) throw new Error("属性 YAML 无效，已保留笔记");
    for (const binding of propertyBindings(propertyTemplate)) {
      if (oldDoc.has(binding.key)) nextDoc.set(binding.key, oldDoc.get(binding.key));
    }
    after = next[1] + nextDoc.toString({ lineWidth: 0 }).trimEnd() + next[3] + after.slice(next[0].length);
  }
  return after;
}
