import { createWriteStream } from 'node:fs';
import { mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';

export const loadProjectInstructions = false;

const apiRoot = 'https://ark.cn-beijing.volces.com/api/v3';
const videoPath = '/contents/generations/tasks';
const outputLimit = 256 * 1024 * 1024;
const types = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/bmp': 'bmp',
  'image/gif': 'gif', 'image/tiff': 'tiff', 'image/heic': 'heic', 'image/heif': 'heif',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'audio/wav': 'wav', 'audio/mpeg': 'mp3',
};

export default async function run(context) {
  const key = context.getCredential('ARK_API_KEY');
  if (!key || !context.remoteModel) throw new Error('请配置火山方舟 API Key 和远端模型 ID。');
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(20 * 60 * 1000)]);
  const result = context.modelId === 'seedream'
    ? await seedream(context, key, signal) : await seedance(context, key, signal);
  return { status: 'succeeded', ...result, files: result.artifacts.map(artifact => artifact.path) };
}

async function request(key, path, method, signal, body) {
  const response = await fetch(apiRoot + path, {
    method, signal, redirect: 'error',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    const error = data.error ?? {};
    throw new Error('火山方舟 ' + response.status + ' ' + (error.code ?? '') + ' '
      + String(error.message ?? '请求失败').slice(0, 450));
  }
  return data;
}

async function references(context, allowed) {
  const inputs = [];
  for (const attachment of context.attachments) {
    const type = attachment.mimeType.split('/')[0];
    if (!allowed.includes(type) || !types[attachment.mimeType]) throw new Error('此模型不支持附件 ' + attachment.name);
    const data = await readFile(attachment.path);
    inputs.push({ type, url: 'data:' + attachment.mimeType + ';base64,' + data.toString('base64') });
  }
  if (Array.isArray(context.parameters.references)) {
    for (const ref of context.parameters.references) {
      if (!allowed.includes(ref?.type) || !/^(https:\/\/|asset:\/\/)/i.test(ref.url ?? '')) {
        throw new Error('参考素材需要支持的类型及 HTTPS URL 或 Ark 素材 ID。');
      }
      inputs.push({ type: ref.type, url: ref.url, role: ref.role });
    }
  }
  if (inputs.reduce((total, input) => total + input.url.length, 0) > 56 * 1024 * 1024) {
    throw new Error('参考附件过大，请使用服务可访问的 HTTPS URL。');
  }
  return inputs;
}

async function seedream(context, key, signal) {
  const inputs = await references(context, ['image']);
  const image = inputs.length === 1 ? inputs[0].url : inputs.length ? inputs.map(input => input.url) : undefined;
  const { size, watermark, sequential_image_generation, sequential_image_generation_options, output_format } = context.parameters;
  context.progress('正在生成图片', 10);
  const data = await request(key, '/images/generations', 'POST', signal, {
    model: context.remoteModel, prompt: context.prompt, image, response_format: 'url', size, watermark,
    sequential_image_generation, sequential_image_generation_options, output_format,
  });
  if (!Array.isArray(data.data) || !data.data.length) throw new Error('Seedream 未返回图片。');
  const artifacts = [];
  context.progress('正在保存图片', 85);
  for (const [index, imageResult] of data.data.entries()) {
    if (imageResult.error) throw new Error('Seedream 图片生成失败：' + String(imageResult.error.code ?? ''));
    artifacts.push(await save(context, 'image-' + (index + 1), imageResult.url,
      imageResult.b64_json, output_format === 'png' ? 'png' : 'jpg', signal));
  }
  context.progress('图片已保存', 100);
  return { summary: '已生成 ' + artifacts.length + ' 张图片。', artifacts };
}

async function seedance(context, key, signal) {
  const refs = await references(context, ['image', 'video', 'audio']);
  const content = [{ type: 'text', text: context.prompt }];
  for (const [index, ref] of refs.entries()) {
    const type = ref.type + '_url';
    const role = ref.role ?? (ref.type === 'image' && refs.length <= 2 && refs.every(item => item.type === 'image')
      ? (index === 0 ? 'first_frame' : 'last_frame') : 'reference_' + ref.type);
    content.push({ type, [type]: { url: ref.url }, role });
  }
  const { duration, ratio, resolution, watermark, generate_audio, seed, return_last_frame } = context.parameters;
  context.progress('正在提交视频生成任务', 5);
  let taskPath;
  try {
    const created = await request(key, videoPath, 'POST', signal, {
      model: context.remoteModel, content, duration, ratio, resolution, watermark, generate_audio, seed, return_last_frame,
    });
    if (typeof created.id !== 'string') throw new Error('Seedance 未返回任务 ID。');
    taskPath = videoPath + '/' + encodeURIComponent(created.id);
    let lastStatus;
    for (;;) {
      await sleep(4000, undefined, { signal });
      const task = await request(key, taskPath, 'GET', signal);
      if (task.status === 'succeeded') {
        context.progress('正在保存视频', 90);
        const video = await save(context, 'video', task.content?.video_url, undefined, 'mp4', signal);
        const artifacts = [video];
        if (task.content?.last_frame_url) {
          artifacts.push(await save(context, 'last-frame', task.content.last_frame_url, undefined, 'jpg', signal));
        }
        context.progress('视频已保存', 100);
        return { summary: '视频已生成并保存。', artifacts };
      }
      if (task.status !== 'running' && task.status !== 'queued') {
        throw new Error('Seedance 状态 ' + String(task.status ?? 'unknown') + '。'
          + String(task.error?.message ?? '').slice(0, 400));
      }
      if (lastStatus !== task.status) context.progress(task.status === 'queued' ? '服务正在排队' : '服务正在生成视频',
        task.status === 'queued' ? 15 : 45);
      lastStatus = task.status;
    }
  } finally {
    if (taskPath && signal.aborted) {
      await request(key, taskPath, 'DELETE', AbortSignal.timeout(2000)).catch(() => {});
    }
  }
}

async function save(context, name, url, base64, fallback, signal) {
  const root = await realpath(context.projectDir);
  const outputRoot = join(root, '.modelroute-workbench-artifacts');
  await mkdir(outputRoot, { recursive: true });
  await checkDirectory(root, outputRoot);
  const directory = join(outputRoot, context.taskId);
  await mkdir(directory, { recursive: true });
  await checkDirectory(root, directory);
  let extension = fallback;
  let response;
  if (url) {
    if (new URL(url).protocol !== 'https:') throw new Error('方舟素材下载需要 HTTPS。');
    response = await fetch(url, { signal, redirect: 'error' });
    if (!response.ok || !response.body) throw new Error('素材下载失败 (' + response.status + ')。');
    if (Number(response.headers.get('content-length')) > outputLimit) throw new Error('素材超过文件大小上限。');
    extension = types[response.headers.get('content-type')?.split(';')[0]]
      ?? (Object.values(types).includes(extname(new URL(url).pathname).slice(1)) ? extname(new URL(url).pathname).slice(1) : fallback);
  } else if (!base64 || base64.length > outputLimit * 2) throw new Error('素材没有有效的输出数据。');
  const filename = name + '.' + extension;
  const target = join(directory, filename);
  const temporary = target + '.part';
  try {
    if (response) {
      let size = 0;
      const limit = new Transform({
        transform(chunk, _encoding, callback) {
          size += chunk.length;
          if (size > outputLimit) callback(new Error('素材超过文件大小上限。'));
          else callback(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(temporary, { flags: 'wx' }), { signal });
    } else {
      await writeFile(temporary, Buffer.from(base64, 'base64'), { signal, flag: 'wx' });
    }
    await rename(temporary, target);
  } finally {
    await unlink(temporary).catch(() => {});
  }
  return { path: relative(root, target).split(sep).join('/'), name: filename };
}

async function checkDirectory(root, directory) {
  const path = relative(root, await realpath(directory));
  if (isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) throw new Error('素材路径不在项目目录内。');
}
