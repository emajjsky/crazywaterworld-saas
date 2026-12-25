import path from 'node:path';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { atomicJson, readJson, withFileLock } from './json-store.mjs';
import { SETTINGS_FORMAT, SETTINGS_SCHEMA_VERSION, SettingsError, importAutomationSettings, migrateSettingsVersion, validateSettings } from './automation-settings.mjs';
import { historyCutoff } from './history-retention.mjs';

export function createSettingsHistory(directory) {
  const root = path.join(directory, 'settings-history');
  function fileFor(accountId) {
    // Windows 文件名不区分大小写，游戏账号标识区分。
    const key = createHash('sha256').update(accountId).digest('hex');
    return path.join(root, key + '.json');
  }

  function read(file) {
    const data = readJson(file, { version: 1, entries: [] });
    if (data?.version !== 1 || !Array.isArray(data.entries)) throw Error('配置历史文件无法读取');
    return data;
  }

  const recent = (entries, now) => {
    const cutoff = historyCutoff(now);
    return entries.filter(entry => Date.parse(entry.at) >= cutoff);
  };

  function summary({ id, name, at, draft }) {
    return { id, name, at, draft };
  }

  return {
    prune(now = Date.now()) {
      let files;
      try { files = fs.readdirSync(root, { withFileTypes: true }); }
      catch (error) { if (error.code === 'ENOENT') return; throw error; }
      for (const entry of files) {
        if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
        const file = path.join(root, entry.name);
        const initial = read(file).entries;
        if (recent(initial, now).length === initial.length) continue;
        withFileLock(file, () => {
          const data = read(file), entries = recent(data.entries, now);
          if (entries.length === data.entries.length) return;
          if (entries.length) atomicJson(file, { ...data, entries });
          else fs.rmSync(file, { force: true });
        });
      }
    },
    list(accountId) {
      return recent(read(fileFor(accountId)).entries).map(summary);
    },
    remove(accountId, id) {
      const file = fileFor(accountId);
      return withFileLock(file, () => {
        const data = read(file);
        data.entries = recent(data.entries);
        const index = data.entries.findIndex(entry => entry.id === id);
        if (index < 0) throw Error('当前游戏账号没有这条配置记录');
        data.entries.splice(index, 1);
        atomicJson(file, data);
        return data.entries.map(summary);
      });
    },
    preview(accountId, id, options) {
      const entry = recent(read(fileFor(accountId)).entries).find(row => row.id === id);
      if (!entry) throw Error('当前游戏账号没有这条配置记录');
      const { name, draft, document } = entry;
      if (!draft) return { name, draft, settings: importAutomationSettings(document, options) };
      const settings = migrateSettingsVersion(document.settings, document.version ?? SETTINGS_SCHEMA_VERSION);
      try {
        return { name, draft, settings: validateSettings(settings, options) };
      } catch (error) {
        if (!(error instanceof SettingsError)) throw error;
        return { name, draft, settings, errors: error.fields };
      }
    },
    save(accountId, name, settings, { draft = false, catalog } = {}) {
      const title = typeof name === 'string' ? name.trim() : '';
      if (!title || title.length > 80) throw Error('请输入 1 至 80 字的配置名称');
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw Error('配置必须是对象');
      const document = { format: SETTINGS_FORMAT, version: SETTINGS_SCHEMA_VERSION,
        settings: draft ? settings : validateSettings(settings, { catalog }) };
      const file = fileFor(accountId);
      return withFileLock(file, () => {
        const data = read(file);
        const entry = { id: randomUUID(), name: title, at: new Date().toISOString(), draft, document };
        data.entries = [entry, ...recent(data.entries)].slice(0, 50);
        atomicJson(file, data);
        return summary(entry);
      });
    },
  };
}
