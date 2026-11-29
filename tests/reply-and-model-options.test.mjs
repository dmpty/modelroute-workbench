import assert from 'node:assert/strict';
import test from 'node:test';
import { renderReply } from '../dist/shared/reply-markdown.js';
import { filterModels } from '../dist/shared/model-options.js';

test('model replies render Markdown and preserve native Windows image references', () => {
  const path = String.raw`E:\workspace\.modelroute-workbench-artifacts\task\picture.png`;
  const html = renderReply('## 结果\n\n**已生成**\n\n![图片](' + path + ')\n\n[打开](<file:///E:/workspace/with%20space.png>)', 'session-id');
  assert.match(html, /<h2>结果<\/h2>/);
  assert.match(html, /<strong>已生成<\/strong>/);
  assert.match(html, /<img [^>]*alt="图片"/);
  assert.ok(html.includes('path=' + encodeURIComponent(path)), html);
  assert.ok(html.includes('path=' + encodeURIComponent('file:///E:/workspace/with%20space.png')), html);
});

test('Windows relative image paths work in bare links, angle destinations and Markdown references', () => {
  const path = String.raw`.\.modelroute-workbench-artifacts\task\picture.png`;
  const html = renderReply('![bare](' + path + ')\n\n![angle](<' + path + '>)\n\n![reference][image]\n\n[image]: <' + path + '>', 'id');
  assert.equal(html.split('path=' + encodeURIComponent(path)).length - 1, 6, html);
});

test('model HTML and script links do not become executable markup', () => {
  const html = renderReply('<img src=x onerror=alert(1)>\n\n[bad](javascript:alert(1))\n\n[docs](https://example.com/doc)', 'id');
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /href="javascript:/);
  assert.match(html, /href="https:\/\/example.com\/doc"/);
});

test('search covers display names, provider and model IDs, with natural alphabetical sorting', () => {
  const models = [
    { id: 'z', label: 'SWE 10', provider: 'devin', modelId: 'code-next', kind: 'devin' },
    { id: 'a', label: 'Gemini Pro', provider: 'google', modelId: 'gemini-pro', kind: 'pi' },
    { id: 'b', label: 'SWE 2', provider: 'devin', modelId: 'code-2', kind: 'devin' },
  ];
  assert.deepEqual(filterModels(models, '').map(item => item.id), ['a', 'b', 'z']);
  assert.deepEqual(filterModels(models, ' DeViN  CODE ').map(item => item.id), ['b', 'z']);
  assert.deepEqual(filterModels(models, 'google pro').map(item => item.id), ['a']);
});
