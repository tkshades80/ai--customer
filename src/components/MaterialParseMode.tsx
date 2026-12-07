import type { ParseMode } from '../services/materials';
export const modeLabel = (mode: ParseMode) =>
  mode === 'asset_only'
    ? '不解析 · 原件直发'
    : mode === 'quote_catalog'
      ? '图文报价清单'
      : mode === 'model_parameters'
        ? '型号参数'
        : mode === 'text_recognition'
          ? '纯文字解析'
          : '图文解析';
const options: [ParseMode, string][] = [
  ['model_parameters', '型号参数 · 用于自动回复'],
  ['asset_only', '不解析 · 原件直发 · 名称、品类、关键词'],
  ['quote_catalog', '图文报价清单 · 产品、配图与单价'],
  ['rich_layout_recognition', '通用解析 · 文字、表格和图片'],
  ['text_recognition', '纯文字解析'],
];
export function MaterialParseMode({
  value,
  onChange,
  disabled,
  modes,
}: {
  value: ParseMode;
  onChange: (mode: ParseMode) => void;
  disabled?: boolean;
  modes?: ParseMode[];
}) {
  return (
    <label className="kb-parse-mode">
      文档解析方式
      <select
        aria-label="文档解析方式"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value as ParseMode)}
      >
        {options
          .filter(([mode]) => !modes || modes.includes(mode))
          .map(([mode, label]) => (
            <option key={mode} value={mode}>
              {label}
            </option>
          ))}
      </select>
    </label>
  );
}
