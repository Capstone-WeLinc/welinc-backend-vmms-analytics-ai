export const REPORTING_MONTH_COUNT = 12;

const manilaCalendar = new Intl.DateTimeFormat('en', {
  timeZone: 'Asia/Manila',
  year: 'numeric',
  month: '2-digit',
});

export function manilaMonthKey(date: Date): string {
  const parts = manilaCalendar.formatToParts(date);
  const year = parts.find((part) => part.type === 'year')!.value;
  const month = parts.find((part) => part.type === 'month')!.value;
  return `${year}-${month}`;
}

export function reportingMonths(date: Date): string[] {
  const [year, month] = manilaMonthKey(date).split('-').map(Number);
  return Array.from({ length: REPORTING_MONTH_COUNT }, (_, index) => {
    const start = new Date(Date.UTC(year, month - REPORTING_MONTH_COUNT + index, 1));
    return start.toISOString().slice(0, 7);
  });
}
