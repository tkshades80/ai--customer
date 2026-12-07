import { useState } from 'react';
import { ChevronDown, Search } from 'lucide-react';
import {
  acquisitionContinents,
  acquisitionMarkets,
  WORLDWIDE_COUNTRY,
  WORLDWIDE_LABEL,
} from '../domain/country-catalog';

const marketGroups = [
  { label: '全部地区', countries: acquisitionMarkets.map((market) => market.value) },
  ...acquisitionContinents,
];

export function AcquisitionCountryPicker({
  selected,
  onChange,
}: {
  selected: string[];
  onChange: (countries: string[]) => void;
}) {
  const [search, setSearch] = useState('');
  const worldwide = selected.includes(WORLDWIDE_COUNTRY);
  const selectedMarkets = worldwide ? [] : selected;
  const selectedSet = new Set(selectedMarkets);
  const value = search.trim().toLowerCase();
  const visible = acquisitionMarkets.filter((market) =>
    `${market.label} ${market.value} ${market.keywords || ''}`.toLowerCase().includes(value),
  );

  return (
    <div role="group" aria-labelledby="acq-target-country-label">
      <div className="acq-field-label acq-country-label" id="acq-target-country-label">
        目标国家
      </div>
      <details className="acq-product-menu">
        <summary>
          选择国家或地区
          <span aria-live="polite">
            {worldwide
              ? WORLDWIDE_LABEL
              : selected.length
                ? `已选 ${selected.length} 项`
                : '请选择'}
          </span>
          <ChevronDown size={14} aria-hidden="true" />
        </summary>
        <div className="acq-product-browser">
          <div className="acq-direction-tabs acq-country-groups" role="group" aria-label="批量选择">
            <button
              type="button"
              className={worldwide ? 'selected' : ''}
              aria-pressed={worldwide}
              onClick={() => onChange(worldwide ? [] : [WORLDWIDE_COUNTRY])}
            >
              {WORLDWIDE_LABEL}
            </button>
            {marketGroups.map(({ label, countries }) => {
              const complete = countries.every((country) => selectedSet.has(country));
              return (
                <button
                  key={label}
                  type="button"
                  className={complete ? 'selected' : ''}
                  aria-pressed={complete}
                  onClick={() => {
                    const group = new Set(countries);
                    onChange(
                      complete
                        ? selectedMarkets.filter((country) => !group.has(country))
                        : [...new Set([...selectedMarkets, ...countries])],
                    );
                  }}
                >
                  {label}
                </button>
              );
            })}
          </div>
          <label className="acq-search-field">
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              aria-label="搜索国家或地区"
              placeholder="搜索中文名、英文名或代码"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.preventDefault();
              }}
            />
          </label>
          {visible.length ? (
            <div className="acq-country-options">
              {visible.map((market) => (
                <label key={market.value}>
                  <input
                    type="checkbox"
                    checked={selectedSet.has(market.value)}
                    onChange={(event) =>
                      onChange(
                        event.target.checked
                          ? [...selectedMarkets, market.value]
                          : selectedMarkets.filter((country) => country !== market.value),
                      )
                    }
                  />
                  {market.label}
                </label>
              ))}
            </div>
          ) : (
            <p className="muted" role="status">
              没有匹配的国家或地区
            </p>
          )}
        </div>
      </details>
    </div>
  );
}
