/* 画和影片放在 src/assets 里。缺了到来画或影片也能跑：用召唤画代替，过渡只靠着色器。 */
const found = import.meta.glob('../assets/*.{jpg,mp4}', { eager: true, query: '?url', import: 'default' }) as Record<string, string>;
const pick = (name: string) => found[`../assets/${name}`];

export const summons = pick('summons.jpg');
export const arrived = pick('arrived.jpg') ?? summons;
export const film: string | undefined = pick('arrive.mp4');
