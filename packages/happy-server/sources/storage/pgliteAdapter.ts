import { PrismaPGlite } from 'pglite-prisma-adapter';

type Driver = Awaited<ReturnType<PrismaPGlite['connect']>>;
// The Prisma driver ABI tags scalar bytes as 13 and byte arrays as 77.
// Adapter 0.7 returns Uint8Array, while Prisma 6's Rust bridge needs a JSON array.
const BYTES = 13, BYTES_ARRAY = 77;
const bytes = (value: unknown) => value instanceof Uint8Array ? Array.from(value) : value;

function queryCompatibility<T extends Pick<Driver, 'queryRaw'>>(driver: T): T {
    const query = driver.queryRaw.bind(driver);
    driver.queryRaw = async (...args) => {
        const result = await query(...args);
        result.rows = result.rows.map(row => row.map((value, index) => {
            const type = result.columnTypes[index];
            if (type === BYTES) return bytes(value);
            if (type === BYTES_ARRAY && Array.isArray(value)) return value.map(bytes);
            return value;
        }));
        return result;
    };
    return driver;
}
function compatibility(driver: Driver): Driver {
    const start = driver.startTransaction.bind(driver);
    driver.startTransaction = async (...args) => queryCompatibility(await start(...args));
    return queryCompatibility(driver);
}

/** Keep this boundary until the standalone server migrates from Prisma 6. */
export class Prisma6PGlite extends PrismaPGlite {
    override async connect() { return compatibility(await super.connect()); }
    override async connectToShadowDb() { return compatibility(await super.connectToShadowDb()); }
}
