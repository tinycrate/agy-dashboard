import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearSubagentReaderCaches,
  readAllAnnotations,
  readAllProjects,
  readAllSubagentMetas,
} from '../readers/subagentReader.js';

const temps: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'agy-subagent-cache-test-'));
  temps.push(d);
  return d;
}

afterEach(() => {
  clearSubagentReaderCaches();
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('subagentReader mtime+size caching', () => {
  it('reuses cached entries when unchanged, refreshes on modification, and prunes deletions', () => {
    const appData = makeTmp();
    const configDir = makeTmp();
    const cid = '11111111-2222-3333-4444-555555555555';
    const childId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

    const annDir = join(appData, 'annotations');
    const subDir = join(appData, 'brain', cid, '.system_generated', 'subagents');
    const projDir = join(configDir, 'projects');
    mkdirSync(annDir, { recursive: true });
    mkdirSync(subDir, { recursive: true });
    mkdirSync(projDir, { recursive: true });

    const annPath = join(annDir, `${cid}.pbtxt`);
    const subPath = join(subDir, `${childId}.json`);
    const projPath = join(projDir, 'proj1.json');

    writeFileSync(annPath, 'title: "Initial Title"\n');
    writeFileSync(
      subPath,
      JSON.stringify({
        conversationId: childId,
        subagentDescriptor: { typeName: 'researcher', role: 'Helper' },
        state: 'SUBAGENT_STATE_IDLE',
      }),
    );
    writeFileSync(
      projPath,
      JSON.stringify({
        id: 'proj-1',
        name: 'Demo',
        projectResources: { resources: [{ folder: { folderUri: 'file:///demo' } }] },
      }),
    );

    // 1. Initial load
    const ann1 = readAllAnnotations(appData);
    const sub1 = readAllSubagentMetas(appData);
    const proj1 = readAllProjects(configDir);
    expect(ann1.get(cid)?.title).toBe('Initial Title');
    expect(sub1.get(childId)?.role).toBe('Helper');
    expect(proj1.get('proj-1')?.name).toBe('Demo');

    // 2. Unchanged files return the exact same cached object references
    const ann2 = readAllAnnotations(appData);
    const sub2 = readAllSubagentMetas(appData);
    const proj2 = readAllProjects(configDir);
    expect(ann2.get(cid)).toBe(ann1.get(cid));
    expect(sub2.get(childId)).toBe(sub1.get(childId));
    expect(proj2.get('proj-1')).toBe(proj1.get('proj-1'));

    // 3. Modified files (different size) refresh immediately
    writeFileSync(annPath, 'title: "Updated Longer Title"\n');
    writeFileSync(
      subPath,
      JSON.stringify({
        conversationId: childId,
        subagentDescriptor: { typeName: 'implementer', role: 'Updated Helper Role' },
        state: 'SUBAGENT_STATE_RUNNING',
      }),
    );
    writeFileSync(
      projPath,
      JSON.stringify({
        id: 'proj-1',
        name: 'Demo Project Renamed',
        projectResources: { resources: [{ folder: { folderUri: 'file:///demo-2' } }] },
      }),
    );

    const ann3 = readAllAnnotations(appData);
    const sub3 = readAllSubagentMetas(appData);
    const proj3 = readAllProjects(configDir);
    expect(ann3.get(cid)?.title).toBe('Updated Longer Title');
    expect(sub3.get(childId)?.role).toBe('Updated Helper Role');
    expect(proj3.get('proj-1')?.name).toBe('Demo Project Renamed');

    // 4. Deleted files are pruned cleanly
    unlinkSync(annPath);
    unlinkSync(subPath);
    unlinkSync(projPath);
    expect(readAllAnnotations(appData).size).toBe(0);
    expect(readAllSubagentMetas(appData).size).toBe(0);
    expect(readAllProjects(configDir).size).toBe(0);
  });

  it('extracts folderUris from gitFolder, folder, and top-level folderUri shapes with deduplication', () => {
    const configDir = makeTmp();
    const projDir = join(configDir, 'projects');
    mkdirSync(projDir, { recursive: true });

    writeFileSync(
      join(projDir, 'mixed.json'),
      JSON.stringify({
        id: 'proj-mixed',
        name: 'Mixed',
        projectResources: {
          resources: [
            { gitFolder: { folderUri: 'file:///git-repo' } },
            { folder: { folderUri: 'file:///nested-folder' } },
            { folderUri: 'file:///top-level-folder' },
            { folderUri: 'file:///git-repo' },
            { gitFolder: { folderUri: 'file:///nested-folder' } },
            { folderUri: '' },
          ],
        },
      }),
    );

    const projects = readAllProjects(configDir);
    expect(projects.get('proj-mixed')?.folderUris).toEqual([
      'file:///git-repo',
      'file:///nested-folder',
      'file:///top-level-folder',
    ]);
  });
});
