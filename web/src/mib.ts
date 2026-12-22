export const mib = (mb: number) => (mb >= 1024 ? `${Math.round((mb / 1024) * 100) / 100} GiB` : `${mb} MiB`)
