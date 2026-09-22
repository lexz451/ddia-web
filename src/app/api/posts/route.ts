import { NextRequest, NextResponse } from "next/server"
import { buildSafePostsQueryString } from "@/lib/utils/post-query-guard"

export async function GET(request: NextRequest) {
    // La query del cliente NO se reenvía: se sanea y se reconstruye. Ver
    // src/lib/utils/post-query-guard.ts — esta ruta habla con Strapi usando
    // API_TOKEN, así que todo lo que pase de aquí va con permisos de lectura
    // totales.
    const query = buildSafePostsQueryString(request.nextUrl.searchParams)

    const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/api/posts?${query}`, {
        headers: {
            'Authorization': `bearer ${process.env.API_TOKEN}`,
        },
        next: { revalidate: 60, tags: ['post'] },
    })

    if (!res.ok) {
        // No devolvemos el detalle del upstream al navegador.
        console.error(`[api/posts] upstream respondió ${res.status} ${res.statusText}`)
        return NextResponse.json({ error: 'Upstream error' }, { status: 502 })
    }

    return NextResponse.json(await res.json(), {
        headers: {
            'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=300',
        },
    })
}
