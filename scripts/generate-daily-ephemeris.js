#!/usr/bin/env node

/**
 * Script para generar efemérides diarias usando IA
 * 
 * Uso:
 * node scripts/generate-daily-ephemeris.js [fecha_opcional]
 * 
 * Ejemplos:
 * node scripts/generate-daily-ephemeris.js              // Genera para mañana
 * node scripts/generate-daily-ephemeris.js 2025-01-15   // Genera para fecha específica
 */

const https = require('https')
const http = require('http')

// Configuración desde variables de entorno
const SUPABASE_URL = process.env.SUPABASE_URL
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY
const OPENAI_API_KEY = process.env.OPENAI_API_KEY
const OPENAI_BASE_URL = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '')

// Los tokens de razonamiento cuentan contra max_completion_tokens: con un límite bajo,
// el modelo puede agotarlo razonando y devolver una respuesta vacía.
const MAX_COMPLETION_TOKENS = 16000

// Configuración de cada intento de generación, en orden
const GENERATION_ATTEMPTS = [
    { model: 'gpt-6.2-sol', reasoning_effort: 'medium' },
    { model: 'gpt-6.2-sol', reasoning_effort: 'low' },
    { model: 'gpt-6.2-sol', reasoning_effort: 'low' },
]

const INSERT_ATTEMPTS = 3
const RETRY_DELAY_MS = 5000
const OPENAI_TIMEOUT_MS = 180000
const SUPABASE_TIMEOUT_MS = 30000

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

if (!OPENAI_API_KEY) {
    console.error('❌ Error: OPENAI_API_KEY no está configurada')
    console.error('Configura tu API key de OpenAI:')
    console.error('export OPENAI_API_KEY="tu-api-key-aqui"')
    process.exit(1)
}

if (!SUPABASE_SERVICE_KEY) {
    console.error('❌ Error: SUPABASE_SERVICE_KEY no está configurada')
    console.error('Configura tu service key de Supabase:')
    console.error('export SUPABASE_SERVICE_KEY="tu-service-key-aqui"')
    process.exit(1)
}

// Función auxiliar para hacer peticiones HTTP
function makeRequest(url, options = {}, data = null) {
    return new Promise((resolve, reject) => {
        const urlObj = new URL(url)
        const isHttps = urlObj.protocol === 'https:'
        const lib = isHttps ? https : http

        const reqOptions = {
            hostname: urlObj.hostname,
            port: urlObj.port || (isHttps ? 443 : 80),
            path: urlObj.pathname + urlObj.search,
            method: options.method || 'GET',
            headers: options.headers || {}
        }

        const req = lib.request(reqOptions, (res) => {
            let body = ''
            res.on('error', reject)
            res.on('data', chunk => body += chunk)
            res.on('end', () => {
                try {
                    const jsonData = JSON.parse(body)
                    resolve({ status: res.statusCode, data: jsonData })
                } catch (e) {
                    resolve({ status: res.statusCode, data: body })
                }
            })
        })

        req.on('error', reject)

        if (options.timeout) {
            req.setTimeout(options.timeout, () => {
                req.destroy(new Error(`Tiempo de espera agotado tras ${options.timeout / 1000}s`))
            })
        }

        if (data) {
            req.write(typeof data === 'string' ? data : JSON.stringify(data))
        }

        req.end()
    })
}

// Función para obtener el nombre del mes
function getMonthName(month) {
    const months = [
        'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
        'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'
    ]
    return months[month - 1]
}

// Función que hace una petición a OpenAI y devuelve la efeméride validada (lanza un error si no es válida)
async function requestEphemeris(prompt, { model, reasoning_effort }) {
    const response = await makeRequest(`${OPENAI_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${OPENAI_API_KEY}`,
            'Content-Type': 'application/json',
        },
        timeout: OPENAI_TIMEOUT_MS,
    }, {
        model,
        messages: [
            {
                role: 'system',
                content: 'Eres un experto en historia de la programación y tecnología. Generas efemérides educativas sobre eventos históricos relacionados con desarrollo de software, lenguajes de programación, frameworks, empresas tecnológicas y hitos importantes en la informática o el desarrollo de software. Respondes siempre en formato JSON válido.'
            },
            {
                role: 'user',
                content: prompt
            }
        ],
        verbosity: 'medium',
        reasoning_effort,
        max_completion_tokens: MAX_COMPLETION_TOKENS,
        response_format: { type: 'json_object' },
    })

    if (response.status !== 200) {
        const error = new Error(`Error de OpenAI: ${response.status} ${JSON.stringify(response.data)}`)
        error.status = response.status
        throw error
    }

    const choice = response.data.choices?.[0]
    const content = choice?.message?.content

    if (!content) {
        const details = [
            `finish_reason: ${choice?.finish_reason ?? 'desconocido'}`,
            `tokens de razonamiento: ${response.data.usage?.completion_tokens_details?.reasoning_tokens ?? 'n/d'}`,
        ]
        if (choice?.message?.refusal) {
            details.push(`refusal: ${choice.message.refusal}`)
        }
        throw new Error(`No se recibió contenido de OpenAI (${details.join(', ')})`)
    }

    // Limpiar la respuesta y extraer JSON si está en un bloque de código
    let cleanContent = content.trim()

    // Si la respuesta está en un bloque de código markdown, extraer el contenido
    if (cleanContent.startsWith('```json') || cleanContent.startsWith('```')) {
        const lines = cleanContent.split('\n')
        const startIndex = lines.findIndex(line => line.startsWith('```'))
        const endIndex = lines.findIndex((line, index) => index > startIndex && line.trim() === '```')

        if (startIndex !== -1 && endIndex !== -1) {
            cleanContent = lines.slice(startIndex + 1, endIndex).join('\n').trim()
        }
    }

    // Parsear la respuesta JSON
    const ephemeris = JSON.parse(cleanContent)

    // Verificar si la IA reportó que no encontró evento verificable
    if (ephemeris.error) {
        throw new Error(`La IA no encontró un evento verificable: ${ephemeris.error}`)
    }

    // Validar que la respuesta tenga la estructura correcta
    if (!ephemeris.event || !ephemeris.historicalYear || !ephemeris.historicalMonth || !ephemeris.historicalDay) {
        throw new Error('Respuesta de IA incompleta')
    }

    // Nota: Permitimos flexibilidad en las fechas para generar contenido educativo

    return ephemeris
}

// Función para generar efeméride usando OpenAI
async function generateEphemeris(targetDate) {
    const day = targetDate.getDate()
    const month = targetDate.getMonth() + 1

    console.log(`🤖 Generando efeméride para ${day} de ${getMonthName(month)}...`)

    const prompt = `Genera una efeméride sobre programación y desarrollo de software para el ${day} de ${getMonthName(month)}.

Busca un evento histórico relacionado con programación, software, lenguajes, frameworks o tecnología que haya ocurrido un ${day} de ${getMonthName(month)} de cualquier año.

Criterios de selección:
- Prioriza eventos centrados en el desarrollo de software: creación o primera versión pública de lenguajes de programación, compiladores, frameworks, librerías, editores, sistemas de control de versiones, bases de datos o sistemas operativos; hitos de la ingeniería de software y el open source; publicaciones o premios relevantes (como el Premio Turing); nacimientos o logros de figuras clave de la programación.
- Antes de elegir, considera varios candidatos y quédate con el más relevante para un público de programadores. Un evento sobre productos de consumo, servicios web, negocios o mercados no es válido si existe un candidato fiable sobre programación para esa fecha.
- Usa eventos de tecnología general solo como último recurso.
- Evita eventos menores como actualizaciones de mantenimiento, versiones menores de productos o anuncios poco relevantes.
- Elige solo eventos cuya fecha exacta (día y mes) sea fiable y esté bien documentada. Si dudas de la fecha, elige otro evento.
- La descripción debe ser breve (1-2 frases), precisa y explicar por qué el hito fue importante.

Responde SOLO en formato JSON:
{
    "event": "Descripción del evento en español",
    "historicalYear": año_del_evento,
    "historicalMonth": ${month},
    "historicalDay": ${day}
}

Ejemplo:
{
    "event": "El 25 de agosto de 1991, Linus Torvalds anuncia públicamente el kernel Linux.",
    "historicalYear": 1991,
    "historicalMonth": 8,
    "historicalDay": 25
}`

    const unavailableModels = new Set()
    let failures = 0

    for (const [index, attempt] of GENERATION_ATTEMPTS.entries()) {
        if (unavailableModels.has(attempt.model)) continue
        if (failures > 0) await sleep(RETRY_DELAY_MS)

        try {
            const ephemeris = await requestEphemeris(prompt, attempt)
            console.log(`✅ Efeméride generada: ${ephemeris.event.substring(0, 100)}...`)
            return ephemeris
        } catch (error) {
            failures++
            console.error(`❌ Intento ${index + 1}/${GENERATION_ATTEMPTS.length} (${attempt.model}, razonamiento ${attempt.reasoning_effort}) fallido: ${error.message}`)

            // Credenciales inválidas o modelo no disponible: repetir la misma petición no cambia el resultado
            if (error.status === 401 || error.status === 403) break
            if (error.status === 404) unavailableModels.add(attempt.model)
        }
    }

    return null
}

// Función para recuperar la efeméride del mismo día de un año anterior
async function findPreviousEphemeris(targetDate) {
    const day = targetDate.getDate()
    const month = targetDate.getMonth() + 1

    try {
        const response = await makeRequest(
            `${SUPABASE_URL}/rest/v1/ephemerides?day=eq.${day}&month=eq.${month}&order=year.desc&limit=1`,
            {
                headers: {
                    'apikey': SUPABASE_SERVICE_KEY,
                    'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
                },
                timeout: SUPABASE_TIMEOUT_MS,
            }
        )

        if (response.status !== 200 || !Array.isArray(response.data)) {
            throw new Error(`Error consultando Supabase: ${response.status} ${JSON.stringify(response.data)}`)
        }

        const previous = response.data[0]

        if (!previous?.event) {
            return null
        }

        console.log(`♻️ Efeméride recuperada del año ${previous.year}: ${previous.event.substring(0, 100)}...`)
        return {
            event: previous.event,
            historicalYear: previous.historical_year ?? null,
            historicalMonth: previous.historical_month ?? null,
            historicalDay: previous.historical_day ?? null,
        }
    } catch (error) {
        console.error('❌ Error recuperando efeméride de un año anterior:', error.message)
        return null
    }
}

// Función para verificar si ya existe una efeméride
async function checkExistingEphemeris(displayDate) {
    try {
        const response = await makeRequest(
            `${SUPABASE_URL}/rest/v1/ephemerides?display_date=eq.${displayDate}`,
            {
                headers: {
                    'apikey': SUPABASE_SERVICE_KEY,
                    'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
                },
                timeout: SUPABASE_TIMEOUT_MS,
            }
        )

        if (response.status === 200 && Array.isArray(response.data) && response.data.length > 0) {
            return response.data[0]
        }

        return null
    } catch (error) {
        console.error('❌ Error verificando efeméride existente:', error.message)
        return null
    }
}

// Función para insertar efeméride en Supabase
async function insertEphemeris(targetDate, ephemerisData) {
    const displayDate = targetDate.toISOString().split('T')[0] // YYYY-MM-DD

    const ephemerisRecord = {
        day: targetDate.getDate(),
        month: targetDate.getMonth() + 1,
        year: targetDate.getFullYear(),
        event: ephemerisData.event,
        display_date: displayDate,
        historical_day: ephemerisData.historicalDay,
        historical_month: ephemerisData.historicalMonth,
        historical_year: ephemerisData.historicalYear,
    }

    console.log(`💾 Insertando efeméride en la base de datos...`)

    for (let attempt = 1; attempt <= INSERT_ATTEMPTS; attempt++) {
        try {
            const response = await makeRequest(`${SUPABASE_URL}/rest/v1/ephemerides`, {
                method: 'POST',
                headers: {
                    'apikey': SUPABASE_SERVICE_KEY,
                    'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
                    'Content-Type': 'application/json',
                    'Prefer': 'return=representation',
                },
                timeout: SUPABASE_TIMEOUT_MS,
            }, ephemerisRecord)

            if (response.status !== 201) {
                const error = new Error(`Error insertando en Supabase: ${response.status} ${JSON.stringify(response.data)}`)
                error.status = response.status
                throw error
            }

            console.log(`✅ Efeméride insertada exitosamente para ${displayDate}`)
            return response.data[0]
        } catch (error) {
            console.error(`❌ Error insertando efeméride (intento ${attempt}/${INSERT_ATTEMPTS}):`, error.message)

            // Solo se reintentan fallos de red y errores transitorios del servidor
            const transient = !error.status || error.status === 429 || error.status >= 500
            if (!transient || attempt === INSERT_ATTEMPTS) {
                throw error
            }

            await sleep(RETRY_DELAY_MS)
        }
    }
}

// Función principal
async function main() {
    console.log('🚀 Iniciando generación de efeméride diaria...')

    // Determinar la fecha objetivo
    const targetDateArg = process.argv[2]
    let targetDate

    if (targetDateArg) {
        targetDate = new Date(targetDateArg + 'T00:00:00.000Z')
        if (isNaN(targetDate.getTime())) {
            console.error('❌ Error: Fecha inválida. Usa formato YYYY-MM-DD')
            process.exit(1)
        }
    } else {
        // Por defecto: mañana
        targetDate = new Date(Date.now() + 24 * 60 * 60 * 1000)
    }

    const displayDate = targetDate.toISOString().split('T')[0]
    console.log(`📅 Fecha objetivo: ${displayDate}`)

    try {
        // Verificar si ya existe una efeméride para esta fecha
        console.log('🔍 Verificando si ya existe una efeméride...')
        const existing = await checkExistingEphemeris(displayDate)

        if (existing) {
            console.log(`⚠️  Ya existe una efeméride para ${displayDate}:`)
            console.log(`   ${existing.event}`)
            console.log('✨ No se necesita generar una nueva.')
            return
        }

        // Generar nueva efeméride
        let ephemerisData = await generateEphemeris(targetDate)

        // Último recurso: reutilizar la efeméride del mismo día de un año anterior
        if (!ephemerisData) {
            console.log('♻️ OpenAI no generó la efeméride. Buscando la del mismo día de un año anterior...')
            ephemerisData = await findPreviousEphemeris(targetDate)

            if (ephemerisData) {
                const warning = `OpenAI no generó la efeméride para ${displayDate}; se reutiliza la de un año anterior. Revisa los errores de los intentos.`
                console.log(process.env.GITHUB_ACTIONS ? `::warning title=Efeméride reutilizada::${warning}` : `⚠️ ${warning}`)
            }
        }

        if (!ephemerisData) {
            console.error('❌ No se pudo generar la efeméride')
            process.exit(1)
        }

        // Insertar en la base de datos
        const insertedEphemeris = await insertEphemeris(targetDate, ephemerisData)

        console.log('🎉 ¡Efeméride generada e insertada exitosamente!')
        console.log(`📖 Evento: ${insertedEphemeris.event}`)
        console.log(`📅 Fecha histórica: ${insertedEphemeris.historical_day}/${insertedEphemeris.historical_month}/${insertedEphemeris.historical_year}`)

    } catch (error) {
        console.error('❌ Error en el proceso:', error.message)
        process.exit(1)
    }
}

// Ejecutar el script
if (require.main === module) {
    main()
} 