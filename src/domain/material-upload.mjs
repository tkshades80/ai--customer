export const pagedMaterialTypes = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
export const isPagedMaterial = (type) => Object.values(pagedMaterialTypes).includes(type);
export const materialPartBytes = 8 * 1024 ** 2;
export const videoTypes = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' };

export function decodeMaterialText(input, stream = false) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const little = bytes[0] === 0xff && bytes[1] === 0xfe;
  const big = bytes[0] === 0xfe && bytes[1] === 0xff;
  try {
    const text = new TextDecoder(little ? 'utf-16le' : big ? 'utf-16be' : 'utf-8', {
      fatal: true,
    }).decode(bytes, { stream });
    if (!text.includes('\0')) return text;
  } catch {}
  throw Object.assign(new Error('无法完整读取此文本的编码。原件已保留，请另存为 UTF-8 后重试。'), {
    status: 422,
  });
}

export function reparseModes(type) {
  if (!type || type === 'video/mp4') return [];
  const modes = ['rich_layout_recognition'];
  if (isPagedMaterial(type)) modes.push('text_recognition');
  if (!type.startsWith('video/')) modes.push('model_parameters');
  if (
    [
      pagedMaterialTypes.pdf,
      pagedMaterialTypes.docx,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel',
      'text/markdown',
    ].includes(type)
  )
    modes.push('quote_catalog');
  modes.push('asset_only');
  return modes;
}
