import { PrismaClient } from "@/generated/prisma/client";

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

function createClient(): PrismaClient {
  // 默认给一个 postgres 占位串：平台构建期可能不注入 DATABASE_URL，
  // 此时走纯 JS 的 PrismaPg 适配器，避免触碰 better-sqlite3 原生模块导致构建失败。
  // 若托管环境注入真实 postgresql:// 连接串则走 Postgres；本地 Docker 注入 file: 路径走 SQLite。
  const url = process.env.DATABASE_URL || "postgresql://db.invalid:5432/build_placeholder";
  const schemaFile = process.env.PRISMA_SCHEMA_FILE || "";
  // 判定依据：file: 连接串或 sqlite schema 文件都视为 SQLite。
  // 只按连接串判断会在构建期误判（无 DATABASE_URL 时默认串是 postgres），
  // 而 client 是按 sqlite schema 生成的，导致 driver adapter 与 provider 不兼容。
  const useSqlite = url.startsWith("file:") || schemaFile.includes("sqlite");

  if (!useSqlite) {
    // 平台托管 PostgreSQL：使用 @prisma/adapter-pg 驱动适配器（纯 JS，无需编译）。
    // 用变量包裹包名，防止打包器在构建期静态解析该依赖——即便本地未安装也不影响构建，
    // 运行时容器已安装则正常加载。
    const pgPkg = "@prisma/adapter-pg";
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { PrismaPg } = require(pgPkg);
    const adapter = new PrismaPg({
      connectionString: url,
      // 平台侧另有代理连接池，应用侧每个进程少量连接即可
      max: 5,
    });
    return new PrismaClient({ adapter });
  }

  // 本地 / 开发：SQLite（better-sqlite3 驱动适配器）。
  // 按需 require，避免平台因缺少原生编译依赖（better-sqlite3）而安装/构建失败。
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const sqlitePkg = "@prisma/adapter-better-sqlite3";
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { PrismaBetterSqlite3 } = require(sqlitePkg);
  const dbPath = url.replace(/^file:/, "");
  const adapter = new PrismaBetterSqlite3({ url: `file:${dbPath}` });
  return new PrismaClient({ adapter });
}

function getClient(): PrismaClient {
  if (!globalForPrisma.prisma) {
    globalForPrisma.prisma = createClient();
  }
  return globalForPrisma.prisma;
}

// 惰性代理：模块被 import 时不实例化 PrismaClient，首次真实查询才创建连接。
// next build 的 “Collecting page data” 阶段会 import 所有 route 模块，
// 若此处立即 new PrismaClient，构建机（无数据库/无 DATABASE_URL）会直接失败。
export const prisma: PrismaClient = new Proxy({} as PrismaClient, {
  get(_target, prop, receiver) {
    const client = getClient() as unknown as Record<string | symbol, unknown>;
    const value = client[prop];
    return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(client) : value;
  },
  has(_target, prop) {
    return prop in (getClient() as unknown as object);
  },
});
