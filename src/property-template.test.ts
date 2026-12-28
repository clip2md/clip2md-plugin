import { describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';
import { applySourceProperties, backfillEmptyNoteDate, propertyBindings, readSourceProperties, renderLocalPropertyValues, sourcePropertyKeys, withSourceNotePropertyTemplate, withSourcePropertyTemplate } from './property-template';
import { preserveLocalTemplateValues } from './desktop-variables';
import { mergeLocalProperties, projectLocalProperties } from './local-properties';
import { NEW_DEFAULT_FRONTMATTER_TEMPLATE } from './settings';

const template='---\ntitle: Cloud\n作者: {{local_author}}\n点赞数: {{local_likes}}\n本地素材: {{local_assets}}\n---';
const render=(values:Record<string,unknown>)=>renderLocalPropertyValues(template,values,value=>value)+'\nbody';
const props=(content:string)=>parseDocument(content.match(/^---\n([\s\S]*?)\n---/)![1]).toJS();
describe('editable source property templates',()=>{
    it('adds readable fields without overwriting existing names, values or custom bindings',()=>{
        const customized=NEW_DEFAULT_FRONTMATTER_TEMPLATE.replace('\n---','\n作者: 我指定的作者\ncustom_byline: "{{local_author}}"\n---');
        const next=withSourcePropertyTemplate(customized);
        expect(next).toContain('作者: 我指定的作者');expect(next).toContain('custom_byline: "{{local_author}}"');
        expect(next.match(/local_author/g)).toHaveLength(1);expect(next).not.toContain('clip2md_');
        expect(next).toContain('"本地资料": {{local_source_note}}');
        expect(withSourcePropertyTemplate(next)).toBe(next);expect(sourcePropertyKeys(next)).toContain('custom_byline');
    });
    it('renders local strings, zero values and asset lists as typed and escaped YAML',()=>{
        const values=props(render({local_author:'作者 "引号"\n下一行',local_likes:0,local_assets:['素材/42/音频.mp3']}));
        expect(values).toMatchObject({作者:'作者 "引号"\n下一行',点赞数:0,本地素材:['素材/42/音频.mp3']});
        expect(props(render({}))).toMatchObject({作者:null,点赞数:null,本地素材:[]});
    });
    it('accepts a trailing newline but rejects malformed or flow-style property templates without changing them',()=>{
        expect(withSourcePropertyTemplate(NEW_DEFAULT_FRONTMATTER_TEMPLATE+'\n')).toContain('{{local_author}}');
        expect(renderLocalPropertyValues(template+'\n',{local_author:'作者'},value=>value)).toContain('作者: 作者');
        expect(()=>withSourcePropertyTemplate('title: no-boundaries')).toThrow('边界');
        expect(()=>withSourcePropertyTemplate('---\n{title: Cloud}\n---')).toThrow('分行');
    });
    it('fills empty generated properties, refreshes untouched properties and preserves edited values',()=>{
        const first=applySourceProperties(render({}),template,{author:'原作者',likes:1},{ });
        expect(props(first.content)).toMatchObject({作者:'原作者',点赞数:1});
        const changed=first.content.replace('作者: 原作者','作者: 我修改的作者');
        const next=applySourceProperties(changed,template,{author:'新作者',likes:2},{author:'原作者',likes:1});
        expect(props(next.content)).toMatchObject({作者:'我修改的作者',点赞数:2});expect(next.preserved).toEqual(['author']);
        const resynced=preserveLocalTemplateValues(next.content,render({local_author:'再次采集',local_likes:3}),42,{local_author:'再次采集',local_likes:3},template);
        expect(props(resynced)).toMatchObject({作者:'我修改的作者',点赞数:2});
    });
    it('fills initially empty [] assets on first apply, updates untouched assets, and preserves intentional user clears',()=>{
        const initial=render({});
        expect(props(initial).本地素材).toEqual([]);
        expect(readSourceProperties(initial,template)).toEqual({});

        const filled=applySourceProperties(initial,template,{assets:['素材/42/video.mp4']},{});
        expect(filled.preserved).toEqual([]);
        expect(props(filled.content).本地素材).toEqual(['素材/42/video.mp4']);
        expect(readSourceProperties(filled.content,template).assets).toEqual(['素材/42/video.mp4']);

        const refreshed=applySourceProperties(filled.content,template,{assets:['素材/42/video.mp4','素材/42/cover.jpg']},{assets:['素材/42/video.mp4']});
        expect(refreshed.preserved).toEqual([]);
        expect(props(refreshed.content).本地素材).toEqual(['素材/42/video.mp4','素材/42/cover.jpg']);

        const cleared=filled.content.replace(/本地素材:[\s\S]*?(?=\n---)/,'本地素材: []');
        const kept=applySourceProperties(cleared,template,{assets:['素材/42/video.mp4','素材/42/new.mp4']},{assets:['素材/42/video.mp4']});
        expect(kept.preserved).toEqual(['assets']);
        expect(props(kept.content).本地素材).toEqual([]);
    });
    it('appends only source_note via withSourceNotePropertyTemplate without clobbering edited properties and supports applying source_note',()=>{
        const edited='---\ntitle: "{{note_title}}"\n我的作者: {{local_author}}\n---';
        const upgraded=withSourceNotePropertyTemplate(edited);
        expect(upgraded).toContain('我的作者: {{local_author}}');
        expect(upgraded).toContain('"本地资料": {{local_source_note}}');
        expect(upgraded).not.toContain('投币数');
        expect(withSourceNotePropertyTemplate(upgraded)).toBe(upgraded);

        const alreadyBound='---\ntitle: "{{note_title}}"\n资料页: {{local_source_note}}\n---';
        expect(withSourceNotePropertyTemplate(alreadyBound)).toBe(alreadyBound);

        const alreadyNamed='---\ntitle: "{{note_title}}"\n本地资料: 自定义\n---';
        expect(withSourceNotePropertyTemplate(alreadyNamed)).toBe(alreadyNamed);

        expect(()=>withSourceNotePropertyTemplate('title: no-boundaries')).toThrow('边界');
        expect(()=>withSourceNotePropertyTemplate('---\n{title: Cloud}\n---')).toThrow('分行');

        const rendered=renderLocalPropertyValues(upgraded,{},value=>value)+'\nbody';
        expect(props(rendered).本地资料).toBeNull();
        const applied=applySourceProperties(rendered,upgraded,{source_note:'[[Clip2MD/_local/42/本地资料|本地资料]]'},{});
        expect(applied.preserved).toEqual([]);
        expect(props(applied.content).本地资料).toBe('[[Clip2MD/_local/42/本地资料|本地资料]]');
    });
    it('supports user-renamed property keys and migrates edited legacy prefixed properties',()=>{
        const customized=template.replace('作者:','创作者:');
        const legacy='---\ntitle: Cloud\nclip2md_local_author: 用户改过的旧作者\n---\nbody';
        const result=applySourceProperties(legacy,customized,{author:'新抓取作者'},{author:'旧抓取作者'});
        expect(props(result.content).创作者).toBe('用户改过的旧作者');expect(result.content).not.toContain('clip2md_local_author');
        expect(result.preserved).toEqual(['author']);
    });
    it('preserves a deliberately deleted property on metadata refresh',()=>{
        const result=applySourceProperties('---\ntitle: Cloud\n点赞数: 1\n---\nbody',template,{author:'新作者'},{author:'旧作者'});
        expect(props(result.content)).not.toHaveProperty('作者');expect(result.preserved).toContain('author');
    });
    it('only projects fields authorized by the template and retains cloud text and formatting',()=>{
        const before=render({local_author:'作者',local_likes:1});
        const after=applySourceProperties(before,template,{author:'新作者',likes:2},{author:'作者',likes:1}).content;
        expect(projectLocalProperties(after,sourcePropertyKeys(template))).toBe(projectLocalProperties(before,sourcePropertyKeys(template)));
        expect(propertyBindings(template).map(binding=>binding.field)).toEqual(['author','likes','assets']);
        expect(projectLocalProperties(after)).toContain('作者: 新作者');
    });
    it('never wraps long WeChat image_detail URLs across lines with YAML backslash continuations',()=>{
        const urlTemplate='---\ntitle: "测试"\nurl: "{{url}}"\n作者: {{local_author}}\ntask_id: {{task_id}}\n---';
        const url59601='https://mp.weixin.qq.com/s?t=pages/image_detail&scene=1&from_masonry=1&__biz=MzY5OTUzMjMxOA==&mid=2247483927&idx=1&sn=bc0511e2d1ce1daae825419eff0016b8&sharer_shareinfo_first=09860faea735a93a6d81daf3bf2bdc4d&sharer_shareinfo=09860faea735a93a6d81daf3bf2bdc4d#wechat_redirect';
        const url61621='https://mp.weixin.qq.com/s?t=pages/image_detail&scene=1&from_masonry=1&__biz=MzY5MjM4OTg3OA==&mid=2247484195&idx=1&sn=697d76e969539b6a336005ddc76e0847&sharer_shareinfo_first=ab1673a138fb9381e35b7c7ab21c2f43&sharer_shareinfo=ab1673a138fb9381e35b7c7ab21c2f43#wechat_redirect';
        const rendered59601=renderLocalPropertyValues(urlTemplate,{},v=>v.replace('{{url}}',url59601).replace('{{task_id}}','59601'));
        const rendered61621=renderLocalPropertyValues(urlTemplate,{},v=>v.replace('{{url}}',url61621).replace('{{task_id}}','61621'));
        const line59601=rendered59601.split('\n').find(line=>line.startsWith('url:'))!;
        const line61621=rendered61621.split('\n').find(line=>line.startsWith('url:'))!;
        expect(line59601).toContain(url59601);
        expect(line61621).toContain(url61621);
        expect(line59601).not.toBe(line61621);
        expect(rendered59601).not.toContain('\\\n');
        expect(rendered61621).not.toContain('\\\n');
    });
    it('does not mark identical values as preserved in mergeLocalProperties',()=>{
        const merged=mergeLocalProperties(
            {author:'原作者',assets:['a.jpg','b.mp4']},
            {author:'原作者',assets:['a.jpg','b.mp4']},
            {},
        );
        expect(merged.preserved).toEqual([]);
        expect(merged.next).toEqual({author:'原作者',assets:['a.jpg','b.mp4']});
    });
    it('backfills empty frontmatter date from local_source_date without overwriting existing or writing invalid dates (D7)',()=>{
        const emptyDateNote='---\ntitle: "测试"\ndate: ""\n发布时间: "2026-12-25 10:30:00"\n---\n正文';
        const filled=backfillEmptyNoteDate(emptyDateNote,'2026-12-25 10:30:00');
        expect(props(filled).date).toBe('2026-12-25');
        expect(filled.endsWith('\n正文')).toBe(true);

        const existingDateNote='---\ntitle: "测试"\ndate: "2026-12-20"\n发布时间: "2026-12-25 10:30:00"\n---\n正文';
        expect(backfillEmptyNoteDate(existingDateNote,'2026-12-25 10:30:00')).toBe(existingDateNote);

        expect(backfillEmptyNoteDate(emptyDateNote,'0')).toBe(emptyDateNote);
        expect(backfillEmptyNoteDate(emptyDateNote,'2026-02-30')).toBe(emptyDateNote);
        expect(backfillEmptyNoteDate(emptyDateNote,'')).toBe(emptyDateNote);
    });
    it('keeps WeChat split fields opt-in in withSourcePropertyTemplate while supporting explicit template bindings (#5)',()=>{
        const expanded=withSourcePropertyTemplate(NEW_DEFAULT_FRONTMATTER_TEMPLATE);
        expect(expanded).toContain('{{local_author}}');
        expect(expanded).not.toContain('{{local_account_name}}');
        expect(expanded).not.toContain('{{local_original_author}}');
        expect(expanded).not.toContain('{{local_reprint_source}}');

        const wechatTemplate='---\ntitle: Cloud\n作者: {{local_author}}\n公众号名称: {{local_account_name}}\n作者署名: {{local_original_author}}\n转载来源: {{local_reprint_source}}\n---';
        const rendered=renderLocalPropertyValues(wechatTemplate,{},v=>v)+'\n正文';
        const applied=applySourceProperties(rendered,wechatTemplate,{
            author:'张三',
            account_name:'深度科技号',
            original_author:'张三',
            reprint_source:'原发科技大号',
        },{});
        expect(applied.preserved).toEqual([]);
        expect(props(applied.content)).toMatchObject({
            作者:'张三',
            公众号名称:'深度科技号',
            作者署名:'张三',
            转载来源:'原发科技大号',
        });
    });
});
