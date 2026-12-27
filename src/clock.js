// One place to read the time, so tests can move the clock.
let fixed = null;
export const now = () => (fixed ? new Date(fixed) : new Date());
export const setNow = (d) => { fixed = d ? new Date(d).getTime() : null; };
