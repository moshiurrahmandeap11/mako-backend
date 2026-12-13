import { PrismaClient } from '@prisma/client';
import https from 'https';
import { env } from './env';
import { logger } from '../utils/logger';

export const prisma = new PrismaClient();

const connectionString = env.DATABASE_URL;

function getNeonSqlEndpoint(connStr: string): string {
  const sanitized = connStr.replace(/^postgres(ql)?:\/\//i, 'http://');
  const parsed = new URL(sanitized);
  if (!parsed.host) {
    throw new Error('Invalid DATABASE_URL: missing host');
  }
  return `https://${parsed.host}/sql`;
}

// Raw HTTPS query helper for pgvector cosine similarity search
export function executeRawNeonQuery<T = any>(query: string, params: any[] = []): Promise<T[]> {
  return new Promise((resolve) => {
    if (!connectionString) {
      resolve([]);
      return;
    }

    let endpoint: string;
    let formattedQuery: string;
    try {
      endpoint = getNeonSqlEndpoint(connectionString);
      // Single-pass parameterization prevents second-order $N injection from param values
      formattedQuery = query.replace(/\$(\d+)(?:::vector)?\b/g, (match, indexStr) => {
        const idx = parseInt(indexStr, 10) - 1;
        if (idx < 0 || idx >= params.length) {
          return match;
        }
        const param = params[idx];
        if (Array.isArray(param)) {
          const nums = param.map((n) => {
            const num = Number(n);
            if (!Number.isFinite(num)) {
              throw new Error('Invalid vector element in SQL parameter');
            }
            return num;
          });
          return `'[${nums.join(',')}]'::vector`;
        }
        if (typeof param === 'string') {
          return `'${param.replace(/'/g, "''")}'`;
        }
        if (typeof param === 'number') {
          if (!Number.isFinite(param)) {
            throw new Error('Invalid numeric SQL parameter');
          }
          return String(param);
        }
        if (typeof param === 'boolean') {
          return param ? 'TRUE' : 'FALSE';
        }
        if (param === null || param === undefined) {
          return 'NULL';
        }
        return `'${String(param).replace(/'/g, "''")}'`;
      });
    } catch (err: any) {
      logger.warn('Failed to prepare Neon SQL query:', err?.message || err);
      resolve([]);
      return;
    }

    const data = JSON.stringify({ query: formattedQuery });

    const req = https.request(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Neon-Connection-String': connectionString,
          'Content-Length': Buffer.byteLength(data),
        },
        family: 4,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              const parsed = JSON.parse(body);
              resolve(parsed.rows || []);
            } catch (e) {
              resolve([]);
            }
          } else {
            logger.warn(`Neon HTTP SQL returned status ${res.statusCode}: ${body}`);
            resolve([]);
          }
        });
      }
    );

    req.on('error', (err) => {
      logger.warn('Neon HTTPS request failed:', err.message);
      resolve([]);
    });
    req.write(data);
    req.end();
  });
}

export async function connectDB() {
  try {
    await prisma.$connect();
    logger.info('Connected to PostgreSQL Database via Prisma');
  } catch (error) {
    logger.warn('Prisma $connect notice:', error);
  }
}
