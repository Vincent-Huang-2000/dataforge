import { describe, expect, it } from 'vitest';
import { strToU8, unzipSync, zipSync } from 'fflate';
import {
  decodeProjectFile,
  encodeProjectFile,
  isProjectFileName,
  PROJECT_FILE_EXTENSION,
} from '@/engine/projectFile';
import type { ProjectFileV1 } from '@/engine/projectFile';
import { createExample } from '@/engine/types';
import type { Example, Project, QualityIssue } from '@/engine/types';

function p(id: string): Project {
  return {
    id,
    name: '客服对话',
    description: '',
    targetModelId: null,
    datasetType: 'sft',
    createdAt: 10,
    updatedAt: 10,
  };
}

function e(id: string, projectId: string, patch: Partial<Example> = {}): Example {
  return createExample({
    id,
    projectId,
    messages: [{ role: 'user', content: '查一下订单' }],
    createdAt: 10,
    updatedAt: 10,
    ...patch,
  });
}

function f(project: Project, examples: Example[]): ProjectFileV1 {
  return { format: 'dataforge-project', version: 1, exportedAt: 30, project, examples };
}

function bytes(value: unknown): ArrayBuffer {
  return new TextEncoder().encode(JSON.stringify(value)).buffer;
}

const emptyField: QualityIssue = {
  type: 'empty_field',
  severity: 'critical',
  message: 'Empty content',
  field: 'messages',
  messageIndex: 0,
  autoFixable: false,
};

const nativeRows = [
  e('chat', 'A', {
    messages: [
      { role: 'system', content: '你是客服。' },
      { role: 'developer', content: '查询订单后再回答。' },
      { role: 'user', content: '订单 42 到了吗？' },
      {
        role: 'assistant',
        content: '',
        reasoning: '先查状态。',
        weight: 0,
        toolCalls: [{ id: 'call_42', name: 'lookup', arguments: '{"order":42}' }],
      },
      { role: 'tool', name: 'lookup', toolCallId: 'call_42', content: '已送达' },
      { role: 'assistant', content: '已送达。', weight: 1 },
    ],
    tools: [
      {
        name: 'lookup',
        description: '查询订单',
        parameters: { type: 'object', properties: { order: { type: 'integer' } } },
      },
    ],
    tokenCount: 50,
  }),
  e('pair', 'A', {
    type: 'preference',
    chosen: [{ role: 'assistant', content: '已送达。' }],
    rejected: [{ role: 'assistant', content: '不知道。' }],
  }),
  e('rating', 'A', {
    type: 'kto',
    completion: [{ role: 'assistant', content: '不知道。' }],
    label: false,
  }),
  e('math', 'A', { type: 'rl', answer: '42' }),
  e('text', 'A', {
    type: 'pretrain',
    split: 'test',
    messages: [{ role: 'assistant', content: ' 第一段。\n\n　第二段。\n' }],
  }),
  e('draft', 'A', {
    messages: [{ role: 'assistant', content: '' }],
    flagged: true,
    reviewed: true,
    tags: ['待复查'],
    split: 'validation',
    qualityIssues: [emptyField],
    qualityScore: 0,
    tokenCount: null,
    updatedAt: 20,
    meta: { provenance: { rows: [0, false, '', null, { source: '手工标注' }] } },
  }),
];

describe('native project files', () => {
  it('recognizes the project extension only at the end, ignoring case', () => {
    expect(isProjectFileName(`客服对话${PROJECT_FILE_EXTENSION}`)).toBe(true);
    expect(isProjectFileName('我的项目.DfPrOjEcT')).toBe(true);
    expect(isProjectFileName('dataset.dfproject.json')).toBe(false);
    expect(isProjectFileName('datasetdfproject')).toBe(false);
  });

  it('round-trips the saved state, including unfinished and empty projects', () => {
    for (const rows of [nativeRows, []]) {
      const expected = f(p('A'), rows);
      expect(decodeProjectFile(encodeProjectFile(expected, 30))).toEqual({
        ...expected,
        version: 2,
      });
    }
  });

  it('writes only the manifest and canonical rows, ignoring unrelated top-level state', () => {
    const snapshot = {
      ...f({ ...p('A'), targetModelId: 'custom-model' }, [e('a', 'A')]),
      exportedAt: 29,
      settings: { theme: 'dark' },
      projects: [p('B')],
    };
    const data = encodeProjectFile(snapshot, 30);
    const entries = unzipSync(new Uint8Array(data));
    expect(Object.keys(entries).sort()).toEqual(['examples.jsonl', 'project.json']);
    expect(JSON.parse(new TextDecoder().decode(entries['project.json']))).toEqual({
      format: 'dataforge-project',
      version: 2,
      exportedAt: 30,
      exampleCount: 1,
      project: snapshot.project,
    });
    const line = new TextDecoder().decode(entries['examples.jsonl']);
    expect(line.endsWith('\n')).toBe(true);
    expect(JSON.parse(line)).not.toHaveProperty('chosen');
  });

  it('reads physical JSONL lines strictly, preserving message newlines', () => {
    const row = e('a', 'A', { messages: [{ role: 'user', content: 'one\n\ntwo' }] });
    const manifest = {
      format: 'dataforge-project',
      version: 2,
      exportedAt: 30,
      project: p('A'),
      exampleCount: 2,
    };
    const pack = (data: Uint8Array, count = 2) =>
      zipSync({
        'project.json': strToU8(JSON.stringify({ ...manifest, exampleCount: count })),
        'examples.jsonl': data,
      }).buffer;
    const first = JSON.stringify(row);
    const second = JSON.stringify({ ...row, id: 'b', reviewed: true });
    expect(decodeProjectFile(pack(strToU8(first + '\r\n' + second))).examples).toEqual([
      row,
      { ...row, id: 'b', reviewed: true },
    ]);
    for (const tail of ['{', first, '  ', JSON.stringify({ ...row, projectId: 'B' })]) {
      expect(() => decodeProjectFile(pack(strToU8(first + '\n' + tail + '\n')))).toThrow(/line 2/i);
    }
    expect(() => decodeProjectFile(pack(strToU8(first)))).toThrow(/exampleCount/);
    expect(() => decodeProjectFile(pack(Uint8Array.of(0xff)))).toThrow(/UTF-8/i);
    expect(() => decodeProjectFile(pack(strToU8('\uFEFF' + first), 1))).toThrow(/line 1/i);
  });

  it('distinguishes missing members, unsupported attachments, and plain filenames in text', () => {
    const wire = encodeProjectFile({ project: p('A'), examples: [e('receipt.jpg', 'A')] }, 1);
    const entries = unzipSync(new Uint8Array(wire));
    const row = JSON.parse(new TextDecoder().decode(entries['examples.jsonl']));
    row.messages[0].content = [{ type: 'image_url', image_url: { url: 'receipt.jpg' } }];
    expect(() =>
      decodeProjectFile(
        zipSync({ ...entries, 'examples.jsonl': strToU8(JSON.stringify(row)) }).buffer,
      ),
    ).toThrow(/line 1.*content.*not supported/i);
    expect(() =>
      decodeProjectFile(zipSync({ 'project.json': entries['project.json'] }).buffer),
    ).toThrow(/missing.*examples.jsonl/i);
    expect(() =>
      decodeProjectFile(zipSync({ ...entries, 'assets/receipt.jpg': new Uint8Array() }).buffer),
    ).toThrow(/media attachment/i);
    expect(() =>
      decodeProjectFile(zipSync({ ...entries, 'sidecar.txt': new Uint8Array() }).buffer),
    ).toThrow(/unsupported.*member/i);
    expect(
      decodeProjectFile(zipSync({ ...entries, 'assets/': new Uint8Array() }).buffer).examples[0].id,
    ).toBe('receipt.jpg');
  });

  const legacyProject = { ...p('A'), settings: { theme: 'dark' } };
  const legacyReply = { role: 'assistant' as const, content: 'yes', settings: {} };
  it.each([
    ['project.settings', f(legacyProject, [])],
    [
      'examples[0].chosen[0].settings',
      f(p('A'), [e('a', 'A', { type: 'preference', chosen: [legacyReply] })]),
    ],
  ] as const)('rejects undeclared record field %s on save and open', (path, archive) => {
    expect(() => encodeProjectFile(archive, 30)).toThrow(path);
    expect(() => decodeProjectFile(bytes(archive))).toThrow(path);
  });

  it('reports non-enumerable tools that JSON would silently omit', () => {
    const row = e('a', 'A', { tools: [{ name: 'lookup', parameters: { type: 'object' } }] });
    Object.defineProperty(row, 'tools', { enumerable: false });
    expect(() => encodeProjectFile(f(p('A'), [row]), 30)).toThrow('examples[0].tools');
  });

  it('preserves incomplete branches and tool calls that still need quality repairs', () => {
    const rows = [
      e('pair', 'A', { type: 'preference', messages: [], rejected: [] }),
      e('tool', 'A', {
        messages: [
          { role: 'tool', content: '' },
          { role: 'assistant', content: '', toolCalls: [{ id: '', name: '', arguments: '{' }] },
        ],
      }),
    ];
    const expected = f(p('A'), rows);
    expect(decodeProjectFile(encodeProjectFile(expected, 30))).toEqual({ ...expected, version: 2 });
  });

  it('rejects invalid archives as a whole', () => {
    const ok = f(p('A'), [e('a', 'A')]);
    for (const bad of [
      { version: 2, projects: [], examples: [] },
      { ...ok, version: 2 },
      { ...ok, examples: [e('b', 'B')] },
      { ...ok, examples: [...ok.examples, ...ok.examples] },
      { ...ok, examples: [{ ...ok.examples[0], reviewed: 'yes' }] },
    ]) {
      expect(() => decodeProjectFile(bytes(bad))).toThrow();
    }
    expect(() => decodeProjectFile(new ArrayBuffer(0))).toThrow();
  });

  it('distinguishes an unrelated format, unsupported version, and corrupt UTF-8 JSON', () => {
    const ok = f(p('A'), []);
    expect(() => decodeProjectFile(bytes({ version: 2, projects: [], examples: [] }))).toThrow(
      /not a .*project file/i,
    );
    expect(() => decodeProjectFile(bytes({ ...ok, version: 2 }))).toThrow(/unsupported.*version/i);
    const damaged = new Uint8Array(bytes({ ...ok, project: { ...ok.project, name: '?' } }));
    damaged[damaged.indexOf('?'.charCodeAt(0))] = 0xff;
    expect(() => decodeProjectFile(damaged.buffer)).toThrow(/UTF-8/);
    expect(() => decodeProjectFile(new TextEncoder().encode('{').buffer)).toThrow(/JSON/);
  });

  it('identifies missing or mistyped project and envelope fields', () => {
    const ok = f(p('A'), []);
    for (const [path, bad] of [
      ['exportedAt', { ...ok, exportedAt: null }],
      ['examples', { ...ok, examples: {} }],
      ['project.id', { ...ok, project: { ...ok.project, id: '' } }],
      ['project.description', { ...ok, project: { ...ok.project, description: undefined } }],
      ['project.datasetType', { ...ok, project: { ...ok.project, datasetType: 'chat' } }],
      ['project.targetModelId', { ...ok, project: { ...ok.project, targetModelId: 12 } }],
    ] as const) {
      expect(() => decodeProjectFile(bytes(bad))).toThrow(path);
    }
    expect(() => encodeProjectFile(ok, Infinity)).toThrow('exportedAt');
  });

  it.each([
    ['projectId', { projectId: 'B' }],
    ['id', { id: 'a' }],
    ['type', { type: 'chat' }],
    ['split', { split: 'val' }],
    ['tags[1]', { tags: ['tag', 0] }],
    ['reviewed', { reviewed: 'yes' }],
    ['flagged', { flagged: undefined }],
    ['tokenCount', { tokenCount: '0' }],
    ['qualityScore', { qualityScore: undefined }],
    ['updatedAt', { updatedAt: null }],
    ['messages', { messages: {} }],
    ['chosen[0].role', { chosen: [{ role: 'human', content: '' }] }],
    ['rejected[0].content', { rejected: [{ role: 'assistant' }] }],
    ['completion[0].weight', { completion: [{ role: 'assistant', content: '', weight: 2 }] }],
    [
      'messages[0].toolCalls[0].arguments',
      {
        messages: [
          { role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'f', arguments: {} }] },
        ],
      },
    ],
    ['label', { label: 0 }],
    ['answer', { answer: null }],
    ['tools[0].parameters', { tools: [{ name: 'lookup', parameters: [] }] }],
    ['qualityIssues[0].type', { qualityIssues: [{ ...emptyField, type: 'bad' }] }],
    ['qualityIssues[0].severity', { qualityIssues: [{ ...emptyField, severity: 'bad' }] }],
    ['qualityIssues[0].field', { qualityIssues: [{ ...emptyField, field: 'tags' }] }],
    ['meta', { meta: [] }],
  ] as const)('reports the invalid row field %s on read and write', (path, patch) => {
    const row = { ...e('b', 'A'), ...patch };
    const bad = f(p('A'), [e('a', 'A'), row as Example]);
    const field = `examples[1].${path}`;
    expect(() => decodeProjectFile(bytes(bad))).toThrow(field);
    expect(() => encodeProjectFile(bad, 30)).toThrow(field);
  });

  it('does not silently turn non-JSON metadata into null', () => {
    const row = e('a', 'A', { meta: { score: NaN } });
    expect(() => encodeProjectFile(f(p('A'), [row]), 30)).toThrow(/meta/);
  });

  it('identifies metadata JSON would omit, replace, or fail to serialize', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const value of [
      undefined,
      [undefined],
      Infinity,
      -0,
      42n,
      () => 'x',
      Symbol('x'),
      new Date(10),
      new Map([['tag', 1]]),
      Array(1),
      cycle,
      { [Symbol('private')]: 1 },
      Object.assign(['tag'], { source: 'x' }),
      Object.defineProperty({}, 'source', { value: 'hidden' }),
      Object.defineProperty({}, 'score', { enumerable: true, get: () => 1 }),
      { toJSON: () => null },
    ]) {
      const row = e('a', 'A', { meta: { nested: { value } } });
      expect(() => encodeProjectFile(f(p('A'), [row]), 30)).toThrow(
        'examples[0].meta.nested.value',
      );
    }
    const row = e('a', 'A', { tools: [{ name: 'f', parameters: { default: NaN } }] });
    expect(() => encodeProjectFile(f(p('A'), [row]), 30)).toThrow(
      'examples[0].tools[0].parameters.default',
    );
  });

  it('rejects raw JSON wrappers that would replace a metadata object with a scalar', () => {
    if ('rawJSON' in JSON && typeof JSON.rawJSON === 'function') {
      const row = e('a', 'A', { meta: { score: JSON.rawJSON('42') } });
      expect(() => encodeProjectFile(f(p('A'), [row]), 30)).toThrow('examples[0].meta.score');
    }
  });

  it('preserves shared JSON values and opaque keys even when they resemble object properties', () => {
    const source = JSON.parse('{"__proto__":{"source":42},"constructor":false}');
    const meta = { first: source, second: source };
    const file = f(p('A'), [e('a', 'A', { meta })]);
    expect(decodeProjectFile(encodeProjectFile(file, 30)).examples[0].meta).toStrictEqual(meta);
  });
});
