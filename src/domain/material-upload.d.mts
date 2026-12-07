export const pagedMaterialTypes: Record<'pdf' | 'docx' | 'pptx', string>;
export function isPagedMaterial(type: string | undefined): boolean;
export const videoTypes: Record<string, string>;
export function decodeMaterialText(input: Uint8Array | ArrayBuffer, stream?: boolean): string;
export const materialPartBytes: number;
export function reparseModes(type: string | undefined): import('../services/materials').ParseMode[];
