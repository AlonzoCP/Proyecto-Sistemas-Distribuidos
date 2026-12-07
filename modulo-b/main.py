from contextlib import contextmanager
from typing import Optional
import os
import time

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
import psycopg2

app = FastAPI()

# Variables de entorno obtenidas del docker-compose (DNS interno)
DB_HOST = os.getenv("DB_HOST", "db-relacional")
DB_NAME = os.getenv("DB_NAME", "negocio_db")
DB_USER = os.getenv("DB_USER", "postgres")
DB_PASS = os.getenv("DB_PASSWORD", "postgres")


class Pedido(BaseModel):
    cliente: str = Field(min_length=1, max_length=100)
    producto: str = Field(min_length=1, max_length=100)
    precio: int = Field(gt=0)
    pago: str = Field(min_length=1, max_length=50)
    timestamp: str


class PedidoUpdate(BaseModel):
    cliente: str = Field(min_length=1, max_length=100)
    producto: str = Field(min_length=1, max_length=100)
    precio: int = Field(gt=0)
    pago: str = Field(min_length=1, max_length=50)
    estado: Optional[str] = Field(default=None, min_length=1, max_length=50)


def get_db_connection():
    return psycopg2.connect(host=DB_HOST, database=DB_NAME, user=DB_USER, password=DB_PASS)


@contextmanager
def get_cursor(commit=False):
    conn = get_db_connection()
    cur = conn.cursor()
    try:
        yield cur
        if commit:
            conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        cur.close()
        conn.close()


def _row_to_pedido(row):
    return {
        "pedido_id": row[0],
        "cliente": row[1],
        "producto": row[2],
        "precio": int(row[3]),
        "pago": row[4],
        "timestamp": str(row[5]),
        "estado": row[6],
    }


def _validar_id(pedido_id: int):
    if pedido_id <= 0:
        raise HTTPException(status_code=400, detail="El ID del pedido debe ser mayor a 0")


def _limpiar_texto(valor: str, campo: str) -> str:
    limpio = valor.strip()
    if not limpio:
        raise HTTPException(status_code=400, detail=f"El campo '{campo}' no puede estar vacío")
    return limpio


@app.on_event("startup")
def startup():
    max_retries = 10
    for i in range(1, max_retries + 1):
        try:
            with get_cursor(commit=True) as cur:
                cur.execute("""
                    CREATE TABLE IF NOT EXISTS pedidos (
                        pedido_id SERIAL PRIMARY KEY,
                        cliente VARCHAR(100),
                        producto VARCHAR(100),
                        precio NUMERIC,
                        pago VARCHAR(50),
                        timestamp VARCHAR(50),
                        estado VARCHAR(50)
                    )
                """)
            print("[Módulo B] Base de datos inicializada correctamente")
            return
        except Exception as e:
            print(f"[Módulo B] PostgreSQL no listo aún ({e}). Reintentando {i}/{max_retries} en 2s...")
            time.sleep(2)
    print("[Módulo B] Advertencia: No se pudo inicializar la BD tras varios intentos.")


@app.get("/health")
def health_check():
    return {"status": "UP", "modulo": "modulo-b-dominio"}


@app.post("/procesar-pedido")
def procesar_pedido(pedido: Pedido):
    cliente = _limpiar_texto(pedido.cliente, "cliente")
    producto = _limpiar_texto(pedido.producto, "producto")
    pago = _limpiar_texto(pedido.pago, "pago")
    try:
        with get_cursor(commit=True) as cur:
            cur.execute(
                """INSERT INTO pedidos (cliente, producto, precio, pago, timestamp, estado)
                   VALUES (%s, %s, %s, %s, %s, %s) RETURNING pedido_id""",
                (cliente, producto, pedido.precio, pago, pedido.timestamp, "RECIBIDO"),
            )
            pedido_id = cur.fetchone()[0]
        return {
            "status": "Procesado",
            "pedido_id": pedido_id,
            "cliente": cliente,
            "producto": producto,
            "precio": pedido.precio,
            "pago": pago,
            "timestamp": pedido.timestamp,
        }
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/pedidos")
def listar_pedidos():
    try:
        with get_cursor() as cur:
            cur.execute(
                "SELECT pedido_id, cliente, producto, precio, pago, timestamp, estado "
                "FROM pedidos ORDER BY timestamp DESC, pedido_id DESC;"
            )
            return [_row_to_pedido(r) for r in cur.fetchall()]
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/pedidos/{pedido_id}")
def obtener_pedido(pedido_id: int):
    _validar_id(pedido_id)
    try:
        with get_cursor() as cur:
            cur.execute(
                "SELECT pedido_id, cliente, producto, precio, pago, timestamp, estado "
                "FROM pedidos WHERE pedido_id = %s;",
                (pedido_id,),
            )
            row = cur.fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Pedido no encontrado")
        return _row_to_pedido(row)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.put("/pedidos/{pedido_id}")
def actualizar_pedido(pedido_id: int, pedido: PedidoUpdate):
    _validar_id(pedido_id)
    cliente = _limpiar_texto(pedido.cliente, "cliente")
    producto = _limpiar_texto(pedido.producto, "producto")
    pago = _limpiar_texto(pedido.pago, "pago")
    estado = _limpiar_texto(pedido.estado, "estado") if pedido.estado is not None else None
    try:
        with get_cursor(commit=True) as cur:
            cur.execute(
                """UPDATE pedidos
                   SET cliente = %s, producto = %s, precio = %s, pago = %s,
                       estado = COALESCE(%s, estado)
                   WHERE pedido_id = %s
                   RETURNING pedido_id, cliente, producto, precio, pago, timestamp, estado;""",
                (cliente, producto, pedido.precio, pago, estado, pedido_id),
            )
            row = cur.fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Pedido no encontrado")
        data = _row_to_pedido(row)
        data["status"] = "Actualizado"
        return data
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.delete("/pedidos/{pedido_id}")
def eliminar_pedido(pedido_id: int):
    _validar_id(pedido_id)
    try:
        with get_cursor(commit=True) as cur:
            cur.execute(
                """DELETE FROM pedidos WHERE pedido_id = %s
                   RETURNING pedido_id, cliente, producto, precio, pago, timestamp, estado;""",
                (pedido_id,),
            )
            row = cur.fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Pedido no encontrado")
        data = _row_to_pedido(row)
        data["status"] = "Eliminado"
        return data
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
