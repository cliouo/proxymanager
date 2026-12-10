import { generateOpenApiDocument } from '@/lib/openapi/document';

export const dynamic = 'force-static';

let cached: ReturnType<typeof generateOpenApiDocument> | null = null;

export async function GET() {
  cached ??= generateOpenApiDocument();
  return Response.json(cached, {
    headers: {
      'Cache-Control': 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800',
    },
  });
}
