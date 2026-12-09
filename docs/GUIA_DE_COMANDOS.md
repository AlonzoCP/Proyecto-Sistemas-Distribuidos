# Guía de comandos — TechOrders U3

Comandos para **operar** el sistema, **demostrar** la alta disponibilidad en la presentación y **usar los scripts** del repositorio. Todo está escrito para **PowerShell en Windows con Docker Desktop**, ejecutado desde la carpeta raíz del repositorio.

> **Convenciones**
> - En PowerShell, `curl` es un alias de `Invoke-WebRequest`. Para el curl real escriba `curl.exe`.
> - El proyecto de Docker Compose se llama `techorders`, así que las redes se llaman `techorders_red-frontend`, `techorders_red-servicios` y `techorders_red-datos`.
> - Contraseñas del entorno de laboratorio: PostgreSQL `postgres/postgres`, replicación `replicator/replicator`, PCP de Pgpool `pcpadmin/pcpadmin`.
> - Si PowerShell bloquea los scripts: `Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass` (solo afecta a esa ventana).

**Direcciones útiles**

| Qué | URL |
|---|---|
| Interfaz (entrada principal, `lb-1`) | http://localhost:8080 |
| Interfaz (entrada de respaldo, `lb-2`) | http://localhost:8081 |
| Estadísticas HAProxy `lb-1` / `lb-2` | http://localhost:8404/stats · http://localhost:8405/stats |
| Estado del clúster (JSON) | http://localhost:8080/api/cluster-status |

**Contenedores:** `lb-1`, `lb-2`, `modulo-a-1`, `modulo-a-2`, `lb-int-1`, `lb-int-2`, `modulo-b-1`, `modulo-b-2`, `modulo-c-1`, `modulo-c-2`, `pg-1`, `pg-2`, `pgpool-1`, `pgpool-2`, `redis-1` … `redis-6` y `redis-cluster-init` (este último corre una vez y termina).

---

## 1. Operación del sistema

### 1.1 Primera vez

```powershell
docker compose up -d --build          # construye las imágenes y levanta todo (5-10 min la primera vez)
docker compose ps                     # repetir hasta que todo diga "(healthy)"
```

Qué esperar durante el arranque:

```powershell
docker logs redis-cluster-init        # debe terminar con "Clúster listo" y salir con código 0
docker logs pg-1 | Select-String ha-entrypoint   # "Inicialización como PRIMARIO (initdb)"
docker logs pg-2 | Select-String ha-entrypoint   # "Clonación terminada: el nodo arrancará como RÉPLICA de pg-1"
```

`redis-cluster-init` aparece como `Exited (0)` en `docker compose ps`; es normal.

### 1.2 Siguientes veces

```powershell
docker compose up -d                  # reutiliza imágenes y datos; arranca lo que esté detenido
docker compose ps
```

Después de **cambiar código** de un módulo, reconstruya solo ese módulo:

```powershell
docker compose up -d --build modulo-a-1 modulo-a-2      # Gateway + interfaz
docker compose up -d --build modulo-b-1 modulo-b-2      # Dominio
docker compose up -d --build modulo-c-1 modulo-c-2      # Auditoría
docker compose restart lb-1 lb-2 lb-int-1 lb-int-2      # tras editar infra/haproxy/*.cfg
```

### 1.3 Detener, reiniciar y limpiar

| Comando | Efecto | ¿Conserva los datos? |
|---|---|---|
| `docker compose stop` | Detiene todos los contenedores | Sí |
| `docker compose start` | Vuelve a arrancar los contenedores detenidos | Sí |
| `docker compose restart` | Reinicia todo | Sí |
| `docker compose restart modulo-b-1` | Reinicia un solo contenedor | Sí |
| `docker compose down` | Elimina contenedores y redes | Sí (quedan los volúmenes) |
| `docker compose down -v` | Elimina contenedores, redes **y volúmenes** | **No: borra PostgreSQL y Redis** |

Para partir de cero antes de una prueba oficial: `docker compose down -v` y luego `docker compose up -d --build`.

### 1.4 Ver información

```powershell
docker compose ps                                          # estado y salud de cada contenedor
docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
docker stats --no-stream                                   # CPU y RAM por contenedor (sin --no-stream: en vivo)
docker compose logs -f --tail 50 modulo-b-1                # logs en vivo de un servicio
docker logs --since 5m pgpool-1                            # últimos 5 minutos
docker compose logs -f modulo-a-1 modulo-a-2 | Select-String "intento"   # ver reintentos del Gateway
docker network ls | Select-String techorders
docker network inspect techorders_red-datos --format "{{range .Containers}}{{.Name}} {{.IPv4Address}}`n{{end}}"
docker volume ls | Select-String techorders
docker inspect modulo-b-1 --format "{{.State.Health.Status}}"
```

### 1.5 Consultar la API desde la consola

Atajos para pegar en la consola al empezar (funcionan en PowerShell 5.1 y 7):

```powershell
function Enviar-Pedido([string]$Lote = 'consola', [string]$Clave = '', [string]$Url = 'http://localhost:8080') {
  $b = @{ cliente = 'Demo Consola'; producto = 'SSD NVMe 1TB'; precio = 64990; pago = 'Debito'; lote = $Lote } | ConvertTo-Json
  $h = @{}; if ($Clave) { $h['Idempotency-Key'] = $Clave }
  Invoke-RestMethod -Method Post -Uri "$Url/api/pedidos" -ContentType 'application/json; charset=utf-8' `
    -Headers $h -Body ([Text.Encoding]::UTF8.GetBytes($b))
}
function Estado([string]$Url = 'http://localhost:8080') {
  $s = Invoke-RestMethod "$Url/api/cluster-status"
  foreach ($k in 'balanceadores_entrada','gateways','balanceadores_internos','dominio','auditoria') {
    $c = $s.$k; $caidos = ($c.nodos | Where-Object estado -ne 'UP').nombre -join ', '
    '{0,-24} {1}/{2}  {3}' -f $k, $c.activos, $c.total, $(if ($caidos) { "CAÍDOS: $caidos" })
  }
  'postgresql               {0}  primario={1}  timeline={2}' -f $s.postgresql.estado, $s.postgresql.primario, $s.postgresql.timeline
  'redis                    {0}  maestros={1}' -f $s.redis.estado, $s.redis.maestros
  'eventos de failover      {0}' -f @($s.eventos_failover).Count
}
```

Uso:

```powershell
Estado                                              # resumen del clúster en 8 líneas
$r = Enviar-Pedido; $r.trazabilidad | ConvertTo-Json -Depth 4     # qué nodo atendió cada fase
Invoke-RestMethod "http://localhost:8080/api/pedidos?limit=5" | Format-Table pedido_id, cliente, nodo_gateway, nodo_dominio
Invoke-RestMethod "http://localhost:8080/api/auditoria?limit=5" | Format-Table key, nodo_gateway, nodo_auditoria
Invoke-RestMethod "http://localhost:8080/api/integridad?lote=consola" | ConvertTo-Json -Depth 4
curl.exe -s -i http://localhost:8080/health          # ver encabezados X-Served-By / X-LB-Node
```

CRUD de pedidos (ver, editar y eliminar por ID). Cada edición o eliminación deja una traza `PEDIDO_EDITADO` / `PEDIDO_ELIMINADO` en Redis antes de modificar PostgreSQL:

```powershell
$id = (Enviar-Pedido).data.pedido_id                                    # crear uno y guardar su ID
Invoke-RestMethod "http://localhost:8080/api/pedidos/$id"               # ver (lectura en el primario)
$b = @{ cliente = 'Demo editado'; producto = 'SSD NVMe 2TB'; precio = 89990; pago = 'Credito'; estado = 'ENVIADO' } | ConvertTo-Json
Invoke-RestMethod -Method Put -Uri "http://localhost:8080/api/pedidos/$id" -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($b))
Invoke-RestMethod -Method Delete -Uri "http://localhost:8080/api/pedidos/$id"
Invoke-RestMethod "http://localhost:8080/api/auditoria?limit=5&evento=PEDIDO_EDITADO" | Format-Table key, pedido_id, estado, nodo_auditoria
```

Estados válidos: `RECIBIDO`, `EN_PROCESO`, `ENVIADO`, `ENTREGADO`, `CANCELADO`. Para mostrar que el CRUD también es tolerante a fallos, editen o eliminen un pedido desde la interfaz justo después de `Matar-PrimarioPG` (sección 2.2): la operación tarda unos cientos de milisegundos más, pero termina bien.

### 1.6 Inspeccionar cada capa

**HAProxy** — en el navegador: http://localhost:8404/stats (columna *Status*: UP/DOWN según los health checks).

```powershell
docker logs lb-int-1 2>&1 | Select-String "is DOWN|is UP"     # historial de retiros y reincorporaciones
```

**PostgreSQL y Pgpool-II**

```powershell
# Nodos vistos por Pgpool: rol, estado, replicación (columnas role, status, replication_state)
docker exec -e PGPASSWORD=postgres pgpool-1 psql -h 127.0.0.1 -U postgres -d postgres -c "show pool_nodes"

# ¿Quién es el primario?  f = primario, t = réplica
docker exec pg-1 psql -U postgres -tAc "select pg_is_in_recovery()"
docker exec pg-2 psql -U postgres -tAc "select pg_is_in_recovery()"

# Replicación (ejecutar en el primario): sync_state = sync → semisíncrona activa
docker exec pg-1 psql -U postgres -c "select application_name, state, sync_state from pg_stat_replication"
docker exec pg-1 psql -U postgres -c "show synchronous_standby_names"

# Watchdog de los dos Pgpool (quién es el líder)
docker exec pgpool-1 pcp_watchdog_info -h 127.0.0.1 -p 9898 -U pcpadmin -w -v

# Eventos de failover registrados por failover.sh
docker exec pg-1 psql -U postgres -d negocio_db -c "select ocurrido_en, nodo_caido, nuevo_primario, detectado_por, detalle from ha_eventos order by id desc limit 5"

# Particionamiento: pedidos por partición y "partition pruning"
docker exec pg-1 psql -U postgres -d negocio_db -c "select tableoid::regclass as particion, count(*) from pedidos group by 1 order by 1"
docker exec pg-1 psql -U postgres -d negocio_db -c "explain select * from pedidos where request_id = '0921ba9c-a472-4b1b-b74c-fc4cfc7edf7b'"
#   → el plan recorre UNA sola partición (pedidos_pX)
```

**Redis Cluster**

```powershell
docker exec redis-1 redis-cli cluster info | Select-String "cluster_state|cluster_size|known_nodes|current_epoch"
docker exec redis-1 redis-cli cluster nodes              # maestros, réplicas y rangos de slots
docker exec redis-1 redis-cli --cluster check 172.29.30.11:6379   # verificación completa (16384 slots cubiertos)
docker exec redis-1 redis-cli cluster keyslot log:0921ba9c-a472-4b1b-b74c-fc4cfc7edf7b   # slot de una clave
docker exec redis-1 redis-cli get log:0921ba9c-a472-4b1b-b74c-fc4cfc7edf7b     # sin -c: "(error) MOVED <slot> <ip>"
docker exec redis-1 redis-cli -c get log:0921ba9c-a472-4b1b-b74c-fc4cfc7edf7b  # con -c: sigue la redirección
foreach ($n in 1..6) { "redis-$n " + (docker exec redis-$n redis-cli dbsize) }  # claves por nodo (sharding)
```

Reemplace el `request_id` de ejemplo por uno real (lo devuelve `Enviar-Pedido` o aparece en la interfaz).

---

## 2. Pruebas para la presentación

**Preparación recomendada:** tres ventanas.
1. Navegador con la interfaz en la pestaña **Monitor de salud** y otra pestaña con http://localhost:8404/stats.
2. Una consola con la **sonda** midiendo en vivo: `docker compose --profile pruebas run --rm -e LOTE=demo -e DURACION_S=600 sonda`. Imprime una línea por cada fallo y, al terminar o con Ctrl+C, el resumen con el RTO.
3. Una consola para inyectar las fallas, con los atajos de la sección 1.5 cargados.

Después de cada prueba, verifique que todo volvió con `Estado` o `docker compose ps`.

### 2.1 Funcionamiento normal

| Demostración | Comando | Qué mostrar |
|---|---|---|
| Trazabilidad de una petición | `(Enviar-Pedido).trazabilidad \| ConvertTo-Json -Depth 4` | Balanceador de entrada, gateway, LB interno y réplicas de B y C |
| Reparto Round Robin en la entrada | `1..10 \| % { (Enviar-Pedido -Lote rr).trazabilidad } \| Group-Object gateway \| Select Name, Count` | 5 / 5 entre `modulo-a-1` y `modulo-a-2` |
| Reparto en la capa interna | `1..10 \| % { (Enviar-Pedido -Lote rr).trazabilidad } \| Group-Object { $_.dominio.nodo } \| Select Name, Count` | Reparto entre `modulo-b-1` y `modulo-b-2` (Least Connections) |
| Idempotencia | `$k = [guid]::NewGuid().Guid; Enviar-Pedido -Clave $k \| Select -Expand data; (Enviar-Pedido -Clave $k).trazabilidad.dominio.duplicado` | Mismo `pedido_id` y `duplicado = True`: un reintento no duplica |
| Integridad | `Invoke-RestMethod "http://localhost:8080/api/integridad?lote=rr" \| ConvertTo-Json -Depth 4` | PostgreSQL = Redis, y reparto por partición |
| Ráfaga visual | En la interfaz: **Enviar 50 pedidos** → **Verificar integridad** | TPS, p95/p99, reparto por réplica |
| Particiones y sharding | Comandos de la sección 1.6 | Conteo por partición, `explain`, claves por nodo Redis |

### 2.2 Caídas y recuperación, capa por capa

Para cada caso: (1) inyectar, (2) mostrar el efecto en el Monitor de salud, la página de HAProxy y la sonda, (3) restablecer.

| # | Falla | Inyectar | Qué observar | Restablecer |
|---|---|---|---|---|
| 1 | Réplica de dominio | `docker kill modulo-b-1` | En ~2 s HAProxy la marca DOWN; la sonda no registra fallos; "Mod B: 1/2" | `docker start modulo-b-1` (vuelve en ~3 s) |
| 2 | Réplica de auditoría | `docker kill modulo-c-1` | Igual que la anterior | `docker start modulo-c-1` |
| 3 | Gateway | `docker kill modulo-a-1` | `lb-1` reintenta en `modulo-a-2`; 0 fallos | `docker start modulo-a-1` |
| 4 | Balanceador interno | `docker kill lb-int-1` | El Gateway alterna a `lb-int-2` (ver `docker compose logs modulo-a-1 \| Select-String intento`) | `docker start lb-int-1` |
| 5 | Balanceador de entrada | `docker kill lb-1` | La interfaz cambia sola a `:8081` ("Entrada activa") y registra el evento | `docker start lb-1` |
| 6 | Instancia de Pgpool | `docker kill pgpool-1` | El Módulo B se conecta a `pgpool-2` (libpq multi-host); 0 fallos | `docker start pgpool-1` |
| 7 | **Primario PostgreSQL** | `docker kill pg-1` (o el que sea primario según `show pool_nodes`) | `docker logs -f pgpool-2 2>&1 \| Select-String "failover\|sync"`: promoción en < 1 s; *timeline* +1; evento en el Monitor | `docker start pg-1` → `docker logs pg-1 \| Select-String ha-entrypoint`: "Reincorporando como réplica"; luego `sync_state = sync` |
| 8 | Réplica PostgreSQL | `docker kill pg-2` | `sync.sh` pasa el primario a asíncrono: las escrituras siguen | `docker start pg-2` → `failback.sh` restablece el modo semisíncrono |
| 9 | **Maestro Redis** | `docker exec redis-2 redis-cli cluster nodes` para ubicar un maestro y luego `docker kill redis-1` (si es maestro) | En 5-7 s su réplica pasa a `master` (`cluster nodes`); evento "redis FAILOVER" en el Monitor | `docker start redis-1` → vuelve como réplica |
| 10 | Réplica lenta / colgada (fallo gris) | `docker pause modulo-b-1` | El health check HTTP vence (1 s) y HAProxy la retira; el Gateway reintenta | `docker unpause modulo-b-1` |
| 11 | `stop` frente a `kill` | `docker stop modulo-b-1` | Apagado ordenado (SIGTERM) frente a corte abrupto (SIGKILL): ambos sin errores para el cliente | `docker start modulo-b-1` |

Variante con las funciones de los scripts (registran la hora exacta en `resultados\eventos-manual.log`):

```powershell
. .\pruebas\caos\caos.ps1
Get-PoolNodes | Format-Table            # nodos PostgreSQL
Get-PrimarioPG                          # nombre del primario actual
Matar-PrimarioPG                        # docker kill del primario, sea cual sea
Get-NodosRedis | Format-Table contenedor, ip, flags, slots
Matar-MaestroRedis                      # docker kill de un maestro Redis
Matar-Contenedor modulo-b-1 ; Iniciar-Contenedor modulo-b-1
```

### 2.3 Fallas de red

| Falla | Inyectar | Qué observar | Restablecer |
|---|---|---|---|
| Latencia +300 ms en una réplica | `Agregar-Latencia modulo-b-1 -Ms 300` | Sube el p95; sin errores; Least Connections le envía menos tráfico | `Quitar-Latencia modulo-b-1` |
| Pérdida de paquetes en un LB interno | `Agregar-Latencia lb-int-1 -Ms 20 -PerdidaPct 30` | Algunos reintentos del Gateway, sin errores para el cliente | `Quitar-Latencia lb-int-1` |
| Réplica más lenta que el timeout | `Agregar-Latencia modulo-c-1 -Ms 4000 -JitterMs 0` | El Gateway corta a los 3 s y reintenta en la otra réplica | `Quitar-Latencia modulo-c-1` |
| **Partición del primario PostgreSQL** | `docker network disconnect techorders_red-datos pg-1` | Pgpool detecta la falla en ~6-8 s y promueve `pg-2` | `docker network connect techorders_red-datos pg-1` y **de inmediato** `docker restart pg-1` (se re-clona como réplica; nunca quedan dos primarios) |
| Réplica de auditoría sin acceso a Redis | `docker network disconnect techorders_red-datos modulo-c-1` | Sigue viva para HAProxy pero responde 503; el Gateway reintenta en `modulo-c-2` | `docker network connect techorders_red-datos modulo-c-1` |
| Partición de un nodo Redis | `docker network disconnect techorders_red-datos redis-1` | Si era maestro, su réplica lo reemplaza | `docker network connect --ip 172.29.30.11 techorders_red-datos redis-1` (**los nodos Redis necesitan su IP fija**: 11 a 16) |

`Agregar-Latencia` usa `tc netem` desde un contenedor auxiliar. El comando equivalente sin las funciones es:

```powershell
docker run --rm --net container:modulo-b-1 --cap-add NET_ADMIN nicolaka/netshoot sh -c 'for i in $(ls /sys/class/net | grep -v lo); do tc qdisc replace dev $i root netem delay 300ms 50ms; done'
docker run --rm --net container:modulo-b-1 --cap-add NET_ADMIN nicolaka/netshoot sh -c 'for i in $(ls /sys/class/net | grep -v lo); do tc qdisc del dev $i root; done'
```

### 2.4 Carga rápida con k6 (sin los orquestadores)

```powershell
# 30 pedidos/s durante 1 minuto (mientras tanto, inyecte fallas a mano en otra consola)
docker compose --profile pruebas run --rm -e LOTE=k6demo -e TASA=30 -e DURACION=1m k6 run /scripts/e1-caida-nodos.js

# Rampa corta de sobrecarga (hasta 100 pedidos/s) y de usuarios (hasta 60)
docker compose --profile pruebas run --rm -e LOTE=k6sob -e TASA_MAX=100 k6 run /scripts/e3-sobrecarga.js
docker compose --profile pruebas run --rm -e LOTE=k6usr -e VUS_MAX=60 k6 run /scripts/e4-usuarios.js
```

Al terminar, k6 imprime el resumen (confirmados, errores 5xx, TPS, p50/p95/p99, reintentos internos) y consulta la integridad del lote.

### 2.5 Recuperación de emergencia

| Situación | Comando |
|---|---|
| Algo quedó detenido después de una prueba | `docker compose up -d` |
| Pgpool muestra un nodo PostgreSQL *down* aunque ya está sano (pasa tras caer **ambos** nodos) | `docker restart pgpool-1 pgpool-2` o `docker exec pgpool-1 pcp_attach_node -h 127.0.0.1 -p 9898 -U pcpadmin -w -n 0` (`-n` = id del nodo según `show pool_nodes`) |
| Las escrituras quedan esperando con la réplica caída | En el **primario**: `docker exec pg-1 psql -U postgres -c "alter system set synchronous_standby_names = ''" -c "select pg_reload_conf()"` |
| Dos nodos PostgreSQL se creen primarios | `docker restart` del que **no** aparece como `primary` en `show pool_nodes`: se re-clona como réplica |
| Redis con slots sin cubrir | `docker exec redis-1 redis-cli --cluster check 172.29.30.11:6379` y luego `--cluster fix` |
| Volver a cero | `docker compose down -v` y `docker compose up -d --build` |

---

## 3. Los scripts del repositorio

### 3.1 Scripts de infraestructura (se ejecutan solos dentro de los contenedores)

| Script | Qué hace | Cuándo corre |
|---|---|---|
| `infra/postgres/ha-entrypoint.sh` | Decide el rol del nodo **antes** de arrancar PostgreSQL. Sin datos y con el otro nodo como primario, se clona con `pg_basebackup`. Si era primario pero el otro nodo ya fue promovido, descarta su copia y se reincorpora como réplica (evita el *split-brain*). | Cada vez que arranca `pg-1` o `pg-2` |
| `infra/postgres/initdb/01-replicacion.sh` | Crea el usuario `replicator`, habilita la replicación en `pg_hba.conf` y activa el modo semisíncrono. | Solo en el primer arranque del primario |
| `infra/postgres/initdb/02-esquema.sql` | Crea la tabla `pedidos` particionada por `HASH(request_id)` en 4 particiones, la tabla `ha_eventos` y datos de ejemplo. | Solo en el primer arranque del primario |
| `infra/pgpool/entrypoint.sh` | Genera `pgpool.conf`, `pool_passwd`, `pool_hba.conf` y `pcp.conf` desde variables de entorno, y arranca Pgpool con `-D` (descarta estados viejos). | Al arrancar `pgpool-1` / `pgpool-2` |
| `infra/pgpool/failover.sh` | Si cae una réplica, pasa el primario a asíncrono. Si cae el primario, promueve la réplica con `pg_promote()` y registra el evento en `ha_eventos`. | Lo llama Pgpool al detectar una falla |
| `infra/pgpool/failback.sh` | Cuando un nodo vuelve al pool, restablece la replicación semisíncrona. | Lo llama Pgpool al reincorporar un nodo |
| `infra/pgpool/sync.sh` | Cambia `synchronous_standby_names` en el primario actual (`'*'` semisíncrono, `''` asíncrono). | Lo usan `failover.sh` y `failback.sh` |
| `infra/redis/cluster-init.sh` | Crea el Redis Cluster (3 maestros + 3 réplicas) la primera vez; si ya existe, no hace nada. | Contenedor efímero `redis-cluster-init` |

### 3.2 Scripts de prueba

**`pruebas/caos/caos.ps1` — biblioteca de funciones de caos.** Se carga con `. .\pruebas\caos\caos.ps1` y cada acción queda registrada con hora UTC en `resultados\eventos-<lote>.log`.

| Función | Uso | Qué hace |
|---|---|---|
| `Matar-Contenedor` / `Iniciar-Contenedor` | `Matar-Contenedor modulo-b-1 -Lote demo` | `docker kill` / `docker start` con registro del evento |
| `Get-PoolNodes` | `Get-PoolNodes \| Format-Table` | Nodos PostgreSQL según Pgpool (prueba `pgpool-1` y, si no responde, `pgpool-2`) |
| `Get-PrimarioPG` / `Matar-PrimarioPG` | `Matar-PrimarioPG -Lote demo` | Busca el primario actual y lo mata |
| `Get-NodosRedis` / `Matar-MaestroRedis` | `Matar-MaestroRedis -Lote demo` | Lista los nodos Redis o mata un maestro con slots asignados |
| `Agregar-Latencia` / `Quitar-Latencia` | `Agregar-Latencia lb-int-1 -Ms 20 -PerdidaPct 30` | Latencia, *jitter* y pérdida de paquetes con `tc netem` (imagen `nicolaka/netshoot`) |
| `Desconectar-Red` / `Conectar-Red` | `Desconectar-Red pg-1 red-datos` · `Conectar-Red redis-1 red-datos -Ip 172.29.30.11` | Particiones de red con `docker network disconnect/connect` |
| `Iniciar-Sonda` / `Iniciar-K6` | `Iniciar-Sonda demo -DuracionS 120` | Lanzan la sonda o k6 en segundo plano, con la salida en `resultados\` |
| `Iniciar-Stats` | `$j = Iniciar-Stats demo` … `Stop-Job $j` | Registra CPU y RAM por contenedor cada ~2 s en `docker-stats-<lote>.csv` |
| `Verificar-Integridad` | `Verificar-Integridad demo` | Consulta `/api/integridad` y lo guarda en `integridad-<lote>.json` |
| `Guardar-EstadoCluster` / `Guardar-Logs` | `Guardar-Logs demo 10m` (logs de los últimos 10 minutos) | Guardan `cluster-status` en JSON y los logs de todos los contenedores |
| `Esperar-Saludable` | `Esperar-Saludable` | Espera a que todos los contenedores estén *healthy* |

**Orquestadores de escenario** (cada uno es una prueba completa y automatizada):

| Script | Duración | Qué hace | Parámetros |
|---|---|---|---|
| `escenario1-caida-nodos.ps1` | ≈ 6 min | Tráfico constante + sonda; mata y restablece en orden `modulo-b-1`, `modulo-a-1`, `modulo-c-1`, el primario PostgreSQL y un maestro Redis | `-Tasa 20` (pedidos/s), `-Lote` |
| `escenario2-red.ps1` | ≈ 7 min | Latencia en una réplica, pérdida de paquetes en un LB interno, réplica más lenta que el timeout, partición del primario PostgreSQL (con reincorporación) y réplica de C sin Redis | `-Tasa 15`, `-Lote` |
| `escenario3-sobrecarga.ps1` | ≈ 5 min | Rampa de escrituras 10 → 400 pedidos/s; compara confirmados con persistidos | `-TasaMax 400`, `-Lote` |
| `escenario4-usuarios.ps1` | ≈ 7 min | Rampa 25 → 300 usuarios (80 % lecturas, 20 % escrituras); análisis por etapa | `-VusMax 300`, `-Lote` |

```powershell
.\pruebas\caos\escenario1-caida-nodos.ps1
.\pruebas\caos\escenario3-sobrecarga.ps1 -TasaMax 150 -Lote e3-ensayo
```

Todos dejan en `resultados\`: `k6-<lote>.txt` y `.json`, `sonda-<lote>-sonda.csv` y `-resumen.json`, `eventos-<lote>.log`, `integridad-<lote>.json`, `cluster-status-<lote>-*.json`, `docker-stats-<lote>.csv` y la carpeta `logs-<lote>\`.

**Generadores de carga**

| Script | Qué hace | Uso |
|---|---|---|
| `pruebas/sonda/sonda.js` | Envía 1 pedido cada `INTERVALO_MS` (200 por defecto) alternando `lb-1` y `lb-2`; guarda cada resultado con marca de tiempo y calcula las ventanas de indisponibilidad y el RTO | `docker compose --profile pruebas run --rm -e LOTE=x -e DURACION_S=120 -e INTERVALO_MS=50 sonda` |
| `pruebas/k6/lib.js` | Funciones comunes: crear pedido, leer, métricas propias (`pedidos_confirmados`, `errores_5xx`, `reintentos_internos`) y resumen final | La importan los escenarios |
| `pruebas/k6/e1-caida-nodos.js` | Tasa constante de escrituras + consulta del dashboard | Variables `TASA`, `DURACION`, `LOTE` |
| `pruebas/k6/e2-red.js` | Escrituras + lecturas a tasa constante | `TASA`, `DURACION`, `LOTE` |
| `pruebas/k6/e3-sobrecarga.js` | Rampa de tasa de escrituras | `TASA_MAX`, `LOTE` |
| `pruebas/k6/e4-usuarios.js` | Rampa de usuarios con comportamiento mixto | `VUS_MAX`, `LOTE` |

### 3.3 Scripts de análisis (Python)

Requieren Python 3; `graficos.py` además necesita `pip install matplotlib`.

| Script | Qué produce | Uso |
|---|---|---|
| `pruebas/analisis/rto.py` | Tabla Markdown con, por cada falla inyectada: fallos vistos por el cliente, tiempo de detección, RTO, latencia máxima y códigos de error | `python pruebas\analisis\rto.py resultados\sonda-<lote>-sonda.csv resultados\eventos-<lote>.log` |
| `pruebas/analisis/por_etapa.py` | Tabla por intervalos de 30 s (usuarios, req/s, TPS, p50/p95/p99, % de error) y el **punto de quiebre** | `python pruebas\analisis\por_etapa.py resultados\k6-<lote>.csv` |
| `pruebas/analisis/graficos.py` | Gráfico de 3 paneles (latencia + p95, TPS, fallidos/s) con las fallas marcadas, y un JSON con TPS, p95, p99, % de error y RTO | `python pruebas\analisis\graficos.py resultados\sonda-<lote>-sonda.csv resultados\eventos-<lote>.log resultados\<lote>.png "Título"` |

---

## 4. Guion sugerido para la demostración (≈ 10 min)

1. **Arquitectura** (1 min): `docker compose ps` y el diagrama `docs/diagramas/topologia-u3.png`.
2. **Funcionamiento** (2 min): ráfaga de 50 en la interfaz → reparto por réplica → **Verificar integridad**. En consola: `Estado` y la prueba de idempotencia.
3. **Caída de aplicación** (1 min): con la sonda corriendo, `docker kill modulo-b-1` → Monitor de salud y HAProxy marcan DOWN → la sonda sigue sin fallos → `docker start modulo-b-1`.
4. **Caída del primario PostgreSQL** (2 min): `docker kill` del primario → logs de `failover.sh` → `show pool_nodes` y *timeline* → `docker start` → reincorporación como réplica y `sync_state = sync`.
5. **Caída de un maestro Redis** (1 min): `docker kill` → `cluster nodes` muestra la promoción.
6. **Partición de red** (1,5 min): `docker network disconnect` del primario → failover → reconexión + `docker restart` → un solo primario.
7. **Cierre** (1,5 min): Ctrl+C en la sonda → RTO y disponibilidad; `rto.py` con los archivos de la sesión.
