import { describe, expect, it, vi } from 'vitest';
import BijiSyncPlugin from './main';
import { NEW_DEFAULT_FRONTMATTER_TEMPLATE } from './settings';
describe('source property template initialization',()=>{
    it('adds fields once and preserves subsequent template edits across repeated enable requests',async()=>{
        const plugin=new BijiSyncPlugin();
        Object.assign(plugin,{settings:{frontmatterTemplate:NEW_DEFAULT_FRONTMATTER_TEMPLATE},saveSettings:vi.fn(async()=>{})});
        await plugin.enableSourcePropertiesTemplate();
        expect(plugin.settings.frontmatterTemplate).toContain('{{local_author}}');
        expect(plugin.settings.frontmatterTemplate).toContain('"本地资料": {{local_source_note}}');
        expect(plugin.settings.sourcePropertiesTemplateInitialized).toBe(true);
        expect(plugin.settings.sourceNotePropertyInitialized).toBe(true);
        plugin.settings.frontmatterTemplate=plugin.settings.frontmatterTemplate.replace('"作者": {{local_author}}','"我的作者": {{local_author}}');
        const edited=plugin.settings.frontmatterTemplate;
        await plugin.enableSourcePropertiesTemplate();
        expect(plugin.settings.frontmatterTemplate).toBe(edited);expect(plugin.saveSettings).toHaveBeenCalledTimes(1);
    });
    it('upgrades existing initialized templates by adding only 本地资料 without clobbering edited properties',async()=>{
        const plugin=new BijiSyncPlugin();
        const edited='---\ntitle: "{{note_title}}"\n我的作者: {{local_author}}\n---';
        Object.assign(plugin,{
            settings:{
                frontmatterTemplate:edited,
                sourcePropertiesTemplateInitialized:true,
                sourceNotePropertyInitialized:false,
            },
            saveSettings:vi.fn(async()=>{})
        });
        await plugin.enableSourcePropertiesTemplate();
        expect(plugin.settings.frontmatterTemplate).toContain('我的作者: {{local_author}}');
        expect(plugin.settings.frontmatterTemplate).toContain('"本地资料": {{local_source_note}}');
        expect(plugin.settings.frontmatterTemplate).not.toContain('投币数');
        expect(plugin.settings.sourceNotePropertyInitialized).toBe(true);
        const upgraded=plugin.settings.frontmatterTemplate;
        await plugin.enableSourcePropertiesTemplate();
        expect(plugin.settings.frontmatterTemplate).toBe(upgraded);
        expect(plugin.saveSettings).toHaveBeenCalledTimes(1);
    });
    it('rolls back the template and initialization flags if saving fails during initial enable or upgrade',async()=>{
        const plugin=new BijiSyncPlugin();
        Object.assign(plugin,{settings:{frontmatterTemplate:NEW_DEFAULT_FRONTMATTER_TEMPLATE},saveSettings:vi.fn(async()=>{throw new Error('disk full');})});
        await expect(plugin.enableSourcePropertiesTemplate()).rejects.toThrow('disk full');
        expect(plugin.settings.frontmatterTemplate).toBe(NEW_DEFAULT_FRONTMATTER_TEMPLATE);
        expect(plugin.settings.sourcePropertiesTemplateInitialized).toBe(false);
        expect(plugin.settings.sourceNotePropertyInitialized).toBe(false);

        const upgradedPlugin=new BijiSyncPlugin();
        const edited='---\ntitle: "{{note_title}}"\n我的作者: {{local_author}}\n---';
        Object.assign(upgradedPlugin,{
            settings:{
                frontmatterTemplate:edited,
                sourcePropertiesTemplateInitialized:true,
                sourceNotePropertyInitialized:false,
            },
            saveSettings:vi.fn(async()=>{throw new Error('disk full');})
        });
        await expect(upgradedPlugin.enableSourcePropertiesTemplate()).rejects.toThrow('disk full');
        expect(upgradedPlugin.settings.frontmatterTemplate).toBe(edited);
        expect(upgradedPlugin.settings.sourcePropertiesTemplateInitialized).toBe(true);
        expect(upgradedPlugin.settings.sourceNotePropertyInitialized).toBe(false);
    });
});
