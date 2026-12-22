# Voz IA — bot de voz para Discord

Bots de voz para Discord con personalidad propia. **Voz IA** es el proyecto y **CAINE** es su primer personaje (hoy el único implementado); se pueden sumar más en `src/characters.ts`.

Habla en canales de voz usando **VoiceStudio** (TTS local, perfil clonado `CAINE-FISH`) y piensa con **Ollama** (LLM local). Sin nube.

```
Discord ──slash command──> bot ──/v1/audio/speech──> VoiceStudio ──PCM 24k──> ffmpeg 48k
                              └──/api/chat─────────> Ollama
```

## Requisitos

1. VoiceStudio abierto y el modelo OmniVoice **con licencia aceptada** (si no, el TTS devuelve 403).
2. Un perfil de voz guardado. El activo se llama `CAINE-FISH` (id `5cdb87ec`).
3. Ollama corriendo (`ollama serve`) con el modelo elegido descargado.
4. Bun y Node ≥ 22.12 en el PATH.
5. Un modelo de transcripción instalado en VoiceStudio (Model Catalogue → **Whisper small**, 0,5 GB) para el modo `/escuchar`.

## Puesta en marcha

```powershell
cd "D:\Ia voice discord\discord-bot"
bun install
Copy-Item .env.example .env
# edita .env: DISCORD_TOKEN, DISCORD_CLIENT_ID y (opcional) DISCORD_GUILD_ID
bun run register
bun run start
```

### Arranque con un doble clic (recomendado en Windows)

`start-bot.ps1` hace todo: cierra el bot viejo, levanta el backend de
VoiceStudio si está caído, verifica el modelo de Ollama, arranca el bot, abre
una ventana con los logs en vivo (`show-logs.ps1`) y se queda vigilando el
backend (si se cae, lo levanta de nuevo).

```powershell
PowerShell -ExecutionPolicy Bypass -File "D:\Ia voice discord\discord-bot\start-bot.ps1"
```

Los logs están en la carpeta del bot, **no** en `%TEMP%`:
`output.log` (lo que dice el bot) y `error.log` (sus errores). Para verlos a
mano en vivo:

```powershell
cd "D:\Ia voice discord\discord-bot"
Get-Content output.log, error.log -Tail 40 -Wait -Encoding utf8
```

Si VoiceStudio se cierra solo, es su watermark invisible (AudioSeal, access
violation en `mark_synthetic`): se apaga con `"watermark.invisible": false` en
`D:\Ia voice discord\VoiceStudio-data\prefs.json`.

Comprobaciones antes de probar en voz:

```powershell
bun run preflight        # ¿está todo listo? backend, voz clonada, Whisper, Ollama, Discord
bun run preflight --tts  # además sintetiza una frase (prueba el perfil de voz de verdad)
bun run preflight --llm  # además carga el 12B y mide (tarda ~1 min en frío)
bun run smoke            # chequeos sin red: estado, presets, barge-in, personajes
bun run bench            # 20 prompts reales contra Ollama: latencia, largo y banderas
```

`preflight` es el primer comando cuando algo no responde: dice en una línea qué
pieza falla y qué hacer (levantar el backend, `ollama pull`, revisar el token,
elegir el perfil de voz). Sale con código 1 si hay algo roto, así que sirve en
scripts.

### Crear la aplicación en Discord (una vez)

1. https://discord.com/developers/applications → **New Application** → nombre.
2. **Bot** → *Reset Token* → pega en `DISCORD_TOKEN`.
3. **General Information** → *Application ID* → pega en `DISCORD_CLIENT_ID`.
4. **Installation** → *Guild Install* → scopes `bot` + `applications.commands`, permisos: **View Channels**, **Send Messages**, **Connect**, **Speak**.
5. Invita el bot con la URL que genera el portal (o `https://discord.com/oauth2/authorize?client_id=TU_ID&permissions=3148800&scope=bot%20applications.commands`).
6. `DISCORD_GUILD_ID`: clic derecho en tu servidor → *Copiar ID del servidor* (con modo desarrollador activo). Con esto los comandos aparecen al instante; sin él, global tarda hasta 1 h.

## Comandos

| Comando | Qué hace |
|---|---|
| `/unirse` | Entra a tu canal de voz y empieza a escuchar en modo `mencion` |
| `/salir` | Sale y corta la reproducción |
| `/decir texto:` | Reproduce ese texto con la voz configurada |
| `/ia pregunta:` | Consulta a Ollama y responde **en voz alta** |
| `/escuchar modo:` | `off` · `mencion` (solo si lo nombran) · `todos` (a cualquiera del canal) |
| `/modo perfil:` | `rapido` · `normal` · `calidad` (ver abajo) |
| `/personaje nombre:` | Cambia el personaje activo (por ahora solo `caine`; se agregan en `src/characters.ts`) |
| `/voz perfil:` | Cambia la voz de ese servidor |
| `/recordar nota:` | Guarda algo que debe recordar en este servidor |
| `/notas` | Muestra lo que recuerda |
| `/olvidar` | Borra la memoria del canal y las notas del servidor |
| `/estado` | VoiceStudio, Ollama, personaje, modo y escucha |

## Modos: latencia contra calidad

En una 3050 de 6 GB el TTS (~2,9 GB) y el LLM no caben enteros juntos, así que cada frase presupuestada se paga dos veces: al generarla y al sintetizarla. Los tres perfiles hacen explícito ese intercambio y se cambian en caliente con `/modo` (queda recordado por servidor).

| | rápido | normal | calidad |
|---|---|---|---|
| Modelo | `qwen3.5:4b` | `gemma4:12b` | `gemma4:12b` |
| Dónde corre | GPU (`num_gpu 16`) | CPU (`num_gpu 0`) | CPU (`num_gpu 0`) |
| Frases en charla | 2 | 3 | 3 |
| Tope con historia | 6 | 8 | 10 |
| `TTS_NUM_STEP` | 6 | 12 | 12 |
| Tokens del LLM | 160 | 300 | 400 |
| Primera frase (medido) | 0,6 s | 13,1-13,9 s | 13,1-13,9 s |
| Primer sonido (medido) | **~3,2 s** | **~16,4 s** | **~16,4 s** |

El modo por defecto es `rapido`: en una charla la espera se nota, y el 12B en CPU
paga ~13 s por turno solo para releer su hoja de personaje (ver abajo).

El preset se aplica con `applyPreset()` en `src/presets.ts`, que escribe sobre `config` — cada llamada lee de ahí, no hay constantes repartidas. `VOICE_PRESET` en `.env` elige el inicial.

**El 12B va en CPU a propósito.** No entra en 6 GB: con `num_gpu=8` ocupaba 0,6 GB y aun así el TTS tardaba 49,5 s por línea en vez de 2,8 s. Ver "Latencia medida" más abajo.

**El modelo es parte del perfil.** `normal` y `calidad` usan el 12B porque el 4B, medido, contesta con relleno o se va de tema (8/20 respuestas con circo metido donde no le preguntaron, un chiste roto, y a "cuéntame un cuento para dormir" responde "¡Buenos días!"). `rápido` usa el 4B a propósito: menos de la mitad de latencia, respuestas más flojas. `resolvePreset()` comprueba que el modelo exista antes de usarlo; si no está instalado, sigue con el de `.env` y lo avisa en el log. Poner `OLLAMA_MODEL` en `.env` desactiva el motor por perfil y fija uno solo.

## Personajes

Voz IA está pensado para tener varios personajes; **CAINE** es el primero. Un personaje (`src/characters.ts`) es todo lo que cambia al cambiarlo: hoja de personalidad, voz, palabras que lo despiertan y preset por defecto. Agregar otro es una entrada más, ningún otro archivo necesita saberlo.

```ts
caine: {
  name: 'Caine',
  persona: PERSONA,                       // src/persona.ts
  voice: config.voiceProfile,             // 5cdb87ec
  triggers: ['caine', 'cain', 'kane', 'caín'],
  preset: 'normal',
  lore: '...',                            // solo entra si preguntan por el mundo
}
```

El **lore** (Luna, Vacío, Bubble, humanos atrapados) no está en la persona: un 4B recita cualquier nombre propio que lea, y lo hacía como relleno en cada respuesta. `turnHint()` lo agrega al prompt **solo** cuando el mensaje pregunta por el circo, la serie, la Luna, el Vacío o Bubble.

## Escuchar el canal

```
micro ──Opus 20 ms──> @discordjs/voice (DAVE) ──opusscript──> PCM 48k estéreo
      ──ffmpeg──> WAV 16k mono ──/v1/audio/transcriptions──> texto
      ──Ollama──> respuesta ──TTS──> vuelta al canal
```

1. `/unirse` (entra con `selfDeaf: false`, obligatorio para recibir audio).
2. `/escuchar modo:mencion` → solo responde cuando el texto transcrito nombra al personaje
   (comparación fonética: "Cain", "Kane", "Checaine" cuentan). `modo:todos` responde a cualquiera.
3. Se corta la frase tras **1,2 s sin paquetes de audio**; se descartan audios de menos de 0,5 s.

Variables de `.env`:

```ini
STT_MODEL=whisper-1
STT_LANGUAGE=es
STT_PROMPT=Charla con CAINE.
MIN_UTTERANCE_SECONDS=0.5
UTTERANCE_SILENCE_MS=1200
TRIGGER_WORD=caine
```

`STT_PROMPT` viaja como `initial_prompt` de Whisper y sesga el reconocimiento del nombre.
Medido: `"¿Cain, me escuchas?"` sin prompt → `"CAINE ¿Me escuchas?"` con prompt.
El filtro de alucinaciones (`src/listen.ts`) descarta los cierres que Whisper inventa sobre
silencio: "¡Suscríbete!", "gracias por ver", "Amara.org", subtítulos.

**Requiere un modelo ASR instalado** en VoiceStudio (Model Catalogue → Whisper small,
0,5 GB). Sin él, `/v1/audio/transcriptions` responde `409 asr_model_missing` y el bot
avisa en el log.

## Barge-in

Si alguien habla encima mientras el bot habla, se aborta la generación
(`AbortController`), se vacía la cola y se corta el audio (`bot.stop`). Sin eso, una
historia de ocho frases seguía sonando 40 s y la frase nueva se descartaba por "ocupado".

La decisión **no** se toma con la bandera `receiver.speaking` de Discord: esa bandera se
activa con una puerta, una respiración o un siseo a −50 dB, y cortaba a Caine a media
frase (17 falsos positivos medidos entre −45 y −68 dB RMS en una sola llamada). Ahora se
cuenta **audio real por encima de −38 dB** y recién a los **0,7 s** se interrumpe; el log
dice cuánto sonó (`barge-in: 1.1 s de voz`). Se ajusta sin tocar código:

```ini
BARGE_IN_MS=700
BARGE_IN_RMS_DB=-38
```

Aparte, si el micrófono del usuario capta los parlantes, Whisper devuelve la frase del
propio Caine y el turno se contestaba a sí mismo. `isOwnEcho()` en `src/index.ts` compara
las palabras del texto con las últimas frases que dijo el bot (60 s): si el 70 % coincide,
la descarta con `[listen] eco de mi propia voz`. Con auriculares no aparece nunca.

## Cómo funciona

- **TTS**: `POST /v1/audio/speech` con `response_format=pcm` → 24 kHz s16le mono.
- **Conversión**: `ffmpeg -f s16le -ar 24000 -ac 1 -i pipe:0 -f s16le -ar 48000 -ac 2 pipe:1` (ffmpeg viene de `ffmpeg-static`).
- **Cola de frases por servidor**: el modelo responde en streaming; cada frase cerrada entra a una cola y se sintetiza **mientras suena la anterior** (`src/audio.ts`). La reproducción sigue en serie, pero una respuesta de 6 frases no paga 6 esperas de TTS.
- **Frases**: `chatStream` corta en cuanto hay un punto, y solo ahí. No se parte una oración en la coma: un fragmento sin su puntuación final cambia la entonación del clon.
- **Largo**: `replyBudget()` decide el tope por el texto del pedido (charla, chiste, historia) y `chatStream` lo aplica en código: un 4B pide "una o dos frases" y escribe seis.
- **Volumen**: cada línea pasa por `normalize()` a `-18 dBFS` RMS con techo de pico `-1 dBFS`. Antes una frase salía a 0 dBFS (clipeando) y la siguiente a -20 dB RMS, y había que tocar el volumen entre frases.
- **Memoria**: últimos 8 turnos por canal. El estado (modo, personaje, voz, escucha, notas e historial) se guarda en `data/state.json` con escritura debounced y `flushState()` en SIGINT; al arrancar se rehidrata.

## Cómo se mide

`bun run bench` corre los 20 prompts de `bench/prompts.ts` por el mismo camino que
el bot (`chatStream`, mismo prompt y mismo presupuesto) y escribe
`bench/results/<modo>-<n>.json`:

```
bun run bench --preset=rapido
bun run bench --preset=normal --tts          # incluye el TTS de la primera frase
bun run bench --preset=calidad --model=... --num-gpu=8 --temp=0.7 --penalty=1.15 --limit=6 --verbose
bun run bench/persona-ab.ts                  # A/B de bloques de la hoja de personaje
```

Mide latencia (`ttfs` = primera frase, `total`, `tts`, `oído`), largo y banderas
(voseo, lore fuera de tema, relleno de asistente, markdown, respuesta vacía), y
guarda las respuestas para leerlas: las banderas no detectan que una respuesta sea
aburrida.

Las dos banderas que deciden el personaje se reportan solas, porque las 20 filas
mezclan cosas distintas:

- `charla N/15` — respuestas de conversación normal que metieron circo, espectáculo,
  Luna o función. Los prompts de historia hablan del mundo a propósito, así que no
  cuentan.
- `relleno N/15` — respuestas de conversación con tono de asistente ("Lamento
  mucho…", "Deberías…", "No tengo herramientas…").

`--no-hint` apaga el empujón del preset, `--verbose` imprime cada respuesta y
`--persona=ruta.txt` prueba otra hoja de personaje sin editar `src/persona.ts`
(las variantes viven en `bench/personas/`).

> Nota de método: hasta `normal-08.json` el banco **no enviaba el mensaje del
> usuario** — solo el prompt de sistema —, así que el modelo inventaba y parecía
> que "ignoraba el tema". Las corridas anteriores se borraron: medían latencia,
> no calidad. Vale la pena desconfiar de un banco que no falla nunca: ese bug no
> lo detectaba ninguna bandera.

## Personalidad de Caine

`src/persona.ts` es la hoja de personaje (~130 palabras). Está armada sobre los
diálogos de la serie (temporadas 1-7: el maestro de ceremonias eufórico) y
**corta antes del quiebre final**, donde Caine se vuelve cruel.

Lo que el banco de pruebas enseñó, y por eso está escrito así:

- **Menos es más.** 700 palabras de reglas → el 4B ignora el tema y obedece solo lo
  último que leyó. 330 con tres ejemplos → repite los ejemplos y la lista de reglas.
  245 (con el bloque de límites) → 2-3 de 6 respuestas con relleno. 110-130 sin
  ejemplos → 0 de 6 banderas con el 12B y contesta el tema. Los ejemplos quedaron
  en el banco, no en el prompt.
- **El prompt va en tuteo.** Escrito en voseo salía un Caine argentino: el modelo
  copia la conjugación que lee. Español neutro de doblaje latino, sin modismos de
  ningún país.
- **El lore no entra gratis.** Nombrar la Luna o el Vacío en la hoja de personaje
  hace que el modelo los recite como relleno en cualquier respuesta; por eso viven
  en `Character.lore` y solo aparecen cuando preguntan por el mundo.
- **El circo no era el problema, era el síntoma.** Prohibirle el mundo no sirvió
  (6/15 charlas seguían con fugas y además sonaba a asistente: "Lamento mucho…",
  "Deberías…"). Lo que lo sacó de ahí fue darle **material propio**: gustos
  concretos que defiende (café cargado, películas de terror, la gente que se ríe
  de sus propios chistes), no comer pero opinar de la comida como crítico, y la
  regla de reaccionar como amigo gracioso en vez de dar consejos. Medido: fugas
  6/15 → 2/15, relleno 12/15 → 1/15, y en la misma corrida el `12b-it-qat` quedó
  en 6/15 con la misma hoja (por eso se descartó).
- **La primera línea fija el tema.** Abrir con "el maestro de ceremonias del circo
  digital" convertía el circo en el tema de todas las respuestas. La identidad va
  comprimida en una frase y el mundo se declara casa, no tema.
- **Los anclajes se recitan en el 4B.** En `rapido`, `qwen3.5:4b` repite "café
  cargado" en varias respuestas y arma frases incoherentes: el modo rápido sirve
  para latencia, no para lucirse. El 12B (normal y calidad) no lo hace.

## Límites conocidos

- Una sola generación a la vez: si cambias `TTS_SPEED`, `TTS_NUM_STEP` o el modelo, reinicia el bot.
- **El 4B es el techo de `rápido`, no del bot.** Con el banco arreglado (`rapido-02.json`): ttfs
  p50 1,6 s y 7/20 banderas, pero contesta con relleno en varios prompts y su chiste se corta.
  Para conversación de verdad, `normal` (12B): p50 3,8 s y respuestas coherentes
  (`normal-08.json`).
- **El 12B no entra en 6 GB.** Con `num_gpu 8` deja 313-422 MB libres y el TTS sobrevive
  (3,3-3,8 s por frase, medido), al costo de ~8,7 s hasta el primer sonido. Cargarlo antes que
  el TTS cuesta 131,9 s de TTS: por eso el arranque calienta TTS y después LLM, y `/modo`
  calienta en segundo plano. La primera carga del modelo desde disco son ~70 s.
- Los modelos *thinking* se llaman con `think: false`. Sin eso gastan todo el presupuesto razonando y devuelven texto vacío (medido: 72 s y respuesta vacía con `qwen3.5:4b`).
- El fin de frase se detecta por **1,2 s sin paquetes de audio** (`AfterInactivity`). Con `AfterSilence` (la bandera de "hablando" de Discord) las frases se partían en trozos de 1-2 s que Whisper no podía transcribir.
- Cada tramo se registra en el log (`frase de N paquetes`, texto, modo, si nombra al personaje): si el bot se queda callado, el log dice por qué.
- La voz usa **semilla fija** (`TTS_SEED=1234`, idéntica byte a byte entre llamadas). Sin semilla, cada frase re-sortea el timbre.
- `position_temperature` (5 por defecto) no lo acepta `/v1/audio/speech`, solo `/generate`.
- ASR elegido: `Systran/faster-whisper-small` (0,5 GB, CUDA).

## Latencia medida en RTX 3050 (6 GB)

Turno completo con los dos motores calientes, **hoja de personaje completa**
(~320 tokens), una frase nueva por turno. Medido el 2026-11-18, después de sacar
el 12B de la GPU:

| Modo | Modelo | Primera frase | TTS de la 1ª frase | **Primer sonido** |
|---|---|---|---|---|
| rápido | `qwen3.5:4b` en GPU (`num_gpu 16`) | 0,6 s | 2,5-2,8 s | **~3,2 s** |
| normal | `gemma4:12b` en CPU (`num_gpu 0`) | 13,1-13,9 s | 2,9-3,2 s | **~16,4 s** |
| calidad | igual que normal | 13,1-13,9 s | 2,9-3,2 s | **~16,4 s** |

**El 12B no entra en la GPU y dejarlo a medias es lo peor de los dos mundos.**
Con `num_gpu=8` ocupaba solo 0,6 GB de VRAM, pero cada línea de TTS pasaba de
2,8 s a **49,5 s** (medido: 49,5 s con el modelo residente contra 2,5 s sin
ningún modelo de Ollama). No era la generación simultánea: era la residencia.
En CPU el 12B hace 5 tok/s (el 4B en GPU, 14 tok/s) y el TTS vuelve a 2,8 s:
el turno queda en ~16 s en vez de 58 s.

**En CPU se paga el prompt, no la respuesta.** Ollama solo reutiliza la caché con
el prompt *idéntico*: la misma pregunta repetida baja a 0,6 s, pero cambiar una
palabra del mensaje del usuario cuesta **12,8 s** de nuevo (320 tokens de hoja a
~27 tok/s de evaluación). Por eso `normal` sirve para respuestas que valen la
espera y `rapido` es el modo de conversación. Mover el hint del system prompt al
mensaje del usuario no cambia nada (medido: 13,6 s contra 12,8 s).

`bun run smoke` lo fija: falla si alguien vuelve a poner el 12B en la GPU.

**Arranque en frío.** La primera respuesta después de cargar el 12B costó 70,9 s de
LLM + 131,9 s de TTS en la misma corrida (`normal-09.json`): los dos motores
peleando por los últimos 400 MB. Por eso el bot calienta en orden al conectar —
TTS (3,1 s) y después LLM (19,9 s con el modelo en caché de disco, ~70 s la
primera vez tras descargarlo) — y `/modo` calienta el motor nuevo en segundo
plano, mientras el usuario sigue leyendo la respuesta del comando.

Capas en la GPU del 4B (`--num-gpu`, medido con el TTS caliente):

| `OLLAMA_NUM_GPU` | ttfs p50 | Primer sonido | VRAM libre |
|---|---|---|---|
| 0 (todo CPU) | 1,7 s | 5,9 s | 1,99 GB |
| 12 | 1,2 s | 4,4 s | ~0,6 GB |
| **16** | **1,0 s** | **3,9 s** | **152 MB** |
| 20 | 0,9 s | 4,8 s | 167 MB |

`OLLAMA_NUM_GPU=16` es el valor de `.env` para el modelo base: 20 capas ya desalojan el TTS y el
primer sonido empeora. Si el TTS falla con error de memoria CUDA, baja a 0 (sigue funcionando, +2 s).

Desglose de un turno (`[turno]` en el log):

| Paso | Tiempo |
|---|---|
| Silencio que cierra la frase | 1,2 s |
| STT Whisper small, 3,7 s de audio (caliente) | 0,7 s |
| LLM: primer token / primera frase | 0,5 – 1,0 s / 1,0 – 2,0 s |
| TTS de esa frase (`num_step=12`, modelo cargado) | 2,5 – 3,0 s |
| **Total hasta el primer sonido** | **~4 s** |

Cómo leer la línea real:

```
[turno] asr=6.5s (3.7s de voz) | llm=6.4s/9.1s | tts1=13.3s | sonido=29.2s | turno=61.1s | total=67.6s | 3 frase(s) | normal | gemma4:12b
```

| Campo | Qué mide |
|---|---|
| `asr` | transcribir la frase (incluye el silencio de 1,2 s que la cierra) |
| `llm` | primer token / primera frase completa del modelo |
| `tts1` | sintetizar la primera línea que se va a oír |
| `sonido` | desde que la frase se cerró (ya transcrita) hasta que el reproductor arranca: debería ser ≈ `primera frase` + `tts1` |
| `turno` | toda la respuesta, incluida la última línea hablada |
| `total` | `asr` + `turno`, lo que espera la persona desde que calla |

Si `sonido` supera los ~10 s con `tts1` alto, el TTS está recargando el modelo: casi
siempre por VRAM ocupada por OBS, Wallpaper Engine, Edge o juegos. `nvidia-smi` lo
confirma. Si `tts1` está bien y `llm` es el alto, el problema es el 12B (RAM/VRAM justa):
`/modo rapido` lo cambia al 4B.

Si el log dice **`audio muy bajo (pico -51 dB): no lo mando a Whisper`**, el problema es
el micrófono, no el bot: Discord está entregando casi silencio y transcribirlo costaba
30-65 s por frase para volver vacío. Se arregla en Discord → Ajustes → Voz y vídeo →
Volumen de entrada (o acercándose al micrófono). El umbral es `MIN_CAPTURE_DB=-40`.

El bot precalienta el TTS al arrancar (`[bot] TTS caliente en N s`), así la primera respuesta
no paga la carga del modelo. Con ≥12 GB de VRAM: `OLLAMA_NUM_GPU=99`.

Las prioridades de CPU importan: la misma respuesta tardó 2,1 s con la máquina libre y 38,1 s
con el resto compitiendo. `scripts/tune-windows.ps1` sube `llama-server`, `ollama` y `bun` a
*AboveNormal* (y opcionalmente baja Wallpaper Engine con `-Wallpaper`).

## Legal

Si grabas o sintetizas voces de otras personas necesitas su consentimiento. El audio se marca como sintético (watermark AudioSeal) y Discord exige avisar cuando un bot graba o emite voz.
