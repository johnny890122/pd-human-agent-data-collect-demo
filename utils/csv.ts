// CSV helpers shared by the group page's exports and the pair codes panel

const escapeCSV = (value: unknown): string => {
  if (value === null || value === undefined) return '';
  const str = String(value);
  // Escape if contains comma, quote, or newline
  return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
};

// YYYYMMDD_HHmmss
export const csvTimestamp = () => new Date().toISOString()
  .replace(/[-:]/g, '')
  .replace(/T/, '_')
  .replace(/\..+/, '')
  .slice(0, 15);

// UTF-8 with BOM so Excel shows the Chinese text correctly
export function downloadCsv(filename: string, headers: string[], rows: string[][]) {
  const csvContent = [headers, ...rows].map(row => row.map(escapeCSV).join(',')).join('\n');
  const blob = new Blob(['﻿' + csvContent], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);
}
