// How the page and the insights write numbers and dates. No Node imports, so it also runs in a
// browser. toLocaleString with options builds a new formatter on every call, which used to be most
// of the time a page took, so each one is kept. They are made on first use because the first Intl
// formatter of a process costs over 10 ms, which every CLI command would pay on import.
const once = <T>(make: () => T) => {
	let made: T | undefined;
	return () => (made ??= make());
};

const plain = once(() => new Intl.NumberFormat('en-US'));
const whole = once(() => new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }));
const cents = once(
	() => new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
);
const monthDay = once(
	() => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
);

export const count = (n: number) => plain().format(n);

export const usd = (n: number) => `$${cents().format(n)}`;

export const wholeUsd = (n: number) => `$${whole().format(n)}`;

/** The UTC day of a timestamp, as "Nov 14". */
export const dayLabel = (iso: string) => monthDay().format(new Date(iso));
