# SISTEMA FORTIS — Manual Operativo Completo
## ⛔ CONFIDENCIAL — NO DIVULGAR, NO PUBLICAR, NO COMPARTIR

> Extraído de 17 clases del sistema Fortis. Propiedad intelectual de su creador.
> Este documento es PRIVADO para uso exclusivo de Arthur en backtesting y operativa.
> NUNCA publicar en GitHub, Moltbook, ni ningún medio público.

---

## 1. GLOSARIO DE TÉRMINOS

| Término | Definición |
|---------|-----------|
| **Vela** | Unidad mínima de análisis. 6 datos: Open, High, Low, Close, Tiempo, **Rango** |
| **Rango** | Distancia High↔Low de una vela. Dato MÁS importante para estructuras |
| **Camino del precio** | Verde: O→L→H→C. Roja: O→H→L→C. Doji: gris, indecisión |
| **Ruido** | Rango contenido dentro del rango anterior. Se ignora. También: todo dentro de una caja |
| **Movimiento** | Sucesión de ≥2 rangos en la misma dirección |
| **Impulso** | Sucesión de movimientos en misma dirección + estructura 2max/2min + ruptura |
| **Tendencia** | Sucesión de ≥2 impulsos en misma dirección |
| **Caja** | Encierra movimientos. Crece mientras continúa, se congela con rango en contra |
| **Checkpoint (Check)** | Último mínimo confirmado (impulso alcista) o último máximo confirmado (bajista) |
| **Pivote** | Punto donde cambia la dirección del impulso. Línea horizontal |
| **Paciente Cero (X)** | Primer pivote detectado. Origen de la primera línea de tendencia |
| **Zig-Zag** | Estructura mínima de impulso: 2 máximos + 2 mínimos en misma dirección |
| **Falla** | Check roto sin estructura de impulso válida en contra; precio retoma dirección original |
| **Etapa 1** | Análisis estructural (pivotes, líneas). NO interpretativo. Mayor jerarquía |
| **Etapa 2** | Patrones chartistas. Interpretativo. Menor jerarquía. Solo mientras patrón sea válido |
| **Convergencia** | 2+ fuentes de información apuntan misma dirección = mayor probabilidad |
| **Bloque** | Grupo de 10 operaciones. Unidad de medición de rendimiento |

---

## 2. JERARQUÍA DE ESTRUCTURAS (Fractal)

```
Rango → Movimiento → Impulso → Tendencia
  (vela)   (≥2 rangos)  (≥2 mov + zigzag)  (≥2 impulsos)
```

**Principio fractal**: Las mismas reglas aplican en TODOS los timeframes.

Cada escalado de nivel = momento potencial de acción (gatillo).

---

## 3. REGLAS DE CONFIGURACIÓN

- **Escala**: OBLIGATORIA logarítmica. Nunca lineal.
- **Fibonacci**: Activar "niveles basados en escala logarítmica"
- **Indicadores**: Solo volumen + RSI. Nada más en el gráfico.
- **Backtesting mínimo**: 1 año de datos antes de operar en real.

---

## 4. REGLAS DE IDENTIFICACIÓN DE ESTRUCTURAS

### 4.1 Rangos y Ruido
- Comparar cada rango con el **último rango cerrado que aportó información**
- Si nuevo rango está contenido en el anterior → **RUIDO** → ignorar
- Si nuevo rango rompe por ambos lados → usar camino del precio para determinar qué pasó primero

### 4.2 Cajas
- Caja VIVA: crece mientras rangos continúan en la dirección del movimiento
- Caja se CONGELA cuando aparece rango en contra
- Caja congelada tiene 2 puntos: **máximo/mínimo por superar** + **checkpoint**
- Todo dentro de caja congelada = RUIDO
- Si nueva caja engulfe completamente la anterior → anterior se elimina y reemplaza

### 4.3 Validación de Impulso (2 condiciones OBLIGATORIAS)
1. **Estructura zig-zag**: 2 máximos + 2 mínimos en misma dirección
2. **Ruptura del checkpoint** del impulso anterior

Ambas deben cumplirse. Si solo una → NO es impulso válido.

### 4.4 Checkpoints Dinámicos
- Se actualizan al último mínimo/máximo confirmado con cada nuevo impulso
- Definen niveles de stop loss y zonas de soporte/resistencia

### 4.5 Pivotes
- Se colocan donde cambia dirección del impulso
- Solo se confirman cuando AMBAS condiciones de impulso se cumplen
- Pivote X (paciente cero) = primer pivote detectado

### 4.6 Fallas
1. Check roto → activar "sospecha de falla"
2. Si NO se forma zig-zag válido Y precio retoma dirección original → falla confirmada
3. Acción: mover checkpoint al nuevo extremo. NO se crea pivote.

---

## 5. LÍNEAS DE TENDENCIA

### 5.1 Reglas 1-2-3-4

| Tipo | Pivotes | Estilo | Strikes para eliminar |
|------|---------|--------|----------------------|
| No confirmada | 1 | Discontinua (punteada) | 3 |
| Confirmada | ≥2 | Continua (sólida) | 4 |

- **Strike**: movimiento (no vela individual) que cruza línea sin crear pivote
- Strikes se cuentan SOLO en el frame donde se dibujó la línea
- Si se forma nuevo pivote en la línea → strikes se resetean a 0
- Línea eliminada → pivote permanece para siempre; solo se elimina la línea

### 5.2 Líneas Inclinadas
- Conectar máximo con máximo, mínimo con mínimo. NUNCA cruzar.
- Siempre confirmadas (sólidas) → siempre 4 strikes para eliminar
- Forman túnel/canal: techo (max→max) y piso (min→min) separados

### 5.3 Ajuste de Líneas
- Si nuevo pivote se forma cerca de línea existente → AJUSTAR la línea, no crear nueva
- Objetivo: maximizar número de toques de pivote

---

## 6. TIMEFRAMES Y FRAMES

### Código de colores
| Frame | Color |
|-------|-------|
| Semanal | Morado |
| Diario | Turquesa |
| 4H | Blanco |
| 1H | Azul |
| 15min | Naranja |
| 5min o menos | Verde |
| Anotaciones | Amarillo |

### Reglas de Frame
- Líneas se operan en su frame Y UN frame inferior
- Strikes solo cuentan en el frame donde se dibujó
- Frame superior SIEMPRE tiene prioridad
- Construcción del mapa: del frame más alto al más bajo

### Velocidad de inversión
| Horizonte | Frame de análisis |
|-----------|------------------|
| Décadas | Mensual |
| Años | Semanal |
| Meses | Diario |
| Semanas | 4H |
| Días | 1H |
| Horas | 15min |

---

## 7. PATRONES DE REVERSIÓN (Etapa 2)

### Regla General
- Patrones de reversión SOLO válidos después de tendencia que revierten
- Entrada: pullback después de ruptura de neckline
- Stop: más allá del pullback (NO del patrón completo)
- Target: **3/4 (75%)** de la amplitud del patrón
- Sin pullback = sin trade (pullback ocurre ~7 de 10 veces)

### 7.1 Doble Techo/Suelo
- Neckline: SIEMPRE horizontal
- Picos desiguales: medir desde el pico MÁS BAJO al neckline
- Volumen: segundo pico con MENOS volumen = patrón válido; volumen igual o mayor = continuación probable

### 7.2 Hombro-Cabeza-Hombro
- Neckline: puede ser inclinada, pero EN CONTRA de la dirección esperada post-patrón
- Volumen: decreciente en cada pico sucesivo (hombro izq > cabeza > hombro der)

### 7.3 Domo / Techo Redondeado
- Neckline: horizontal
- Target: 3/4 de amplitud

### 7.4 Taza y Mango (Cup & Handle)
- Handle debe retroceder entre 38.2% y 50% de la taza (medido base a neckline)
- < 38.2% = fondo redondeado (ignorar handle)
- > 50% = triángulo ascendente (no cup & handle)
- Solo válido después de tendencia bajista

### 7.5 Cuñas (Wedges)
- Ambas líneas apuntan en MISMA dirección
- Rompen en dirección OPUESTA a donde apuntan
- Target: retroceso Fibonacci entre 50% y 61.8%
- Stops más amplios que otros patrones (falsos rompimientos frecuentes)
- Cuñas en "5 de 5" de Elliott = mejores trades

---

## 8. PATRONES DE CONTINUACIÓN

### 8.1 Bandera (Flag)
- Canal inclinado en contra de la tendencia previa
- Target 1: 3/4 de amplitud del canal
- Target 2: 3/4 del mástil (movimiento previo al canal)
- Invalidación: si canal retrocede 100% del mástil → ya NO es bandera

### 8.2 Cuña como Continuación
- Cuña apunta en contra de la tendencia previa
- Target 1: amplitud entre 50% y 61% retroceso
- Target 2: 3/4 del mástil

### 8.3 Triángulos
- **Simétrico**: NEUTRAL. Puede romper en cualquier dirección
- **Ascendente/Descendente**: también NEUTRAL a pesar del nombre
- Target 1: amplitud en punto de ruptura
- Target 2: base del triángulo a 3/4
- Liquidar en primer target, re-entrar si rompe

### 8.4 Banderín (Pennant)
- Triángulo simétrico + mástil
- NEUTRAL en la práctica
- Común en Onda 4 de Elliott

### 8.5 Megáfono
- Cuña invertida (expandiendo)
- Rompe por el lado MENOS inclinado
- Target: amplitud perpendicular a línea más inclinada, a 3/4

---

## 9. CANALES — El Patrón #1

- Patrón más importante. Si solo pudieras dominar uno, canales.
- **Formación**: mínimo 3 puntos (2 de un lado, 1 del otro)
- **Mediana**: válida como zona operativa después de 3 reacciones claras
- **Extensión**: al romper canal, duplicar/extender
- **>45° inclinación**: targets casi siempre se completan
- **<45° inclinación**: targets pueden quedar cortos
- **Canal horizontal**: SIEMPRE neutral, sin importar tendencia previa

---

## 10. GATILLOS DE ENTRADA (TRIGGERS)

### Requisitos (3 condiciones OBLIGATORIAS para trade válido)
1. **Zona**: precio en zona de interés (línea Etapa 1 o Etapa 2)
2. **Ratio (RAT)**: mínimo 1:1 riesgo/beneficio
3. **Gatillo**: patrón de entrada válido

### 10.1 Gatillos de Reversión (entrada al CIERRE de vela)

| Gatillo | Descripción | Ideal | Mínimo |
|---------|-------------|-------|--------|
| **Envolvente** | Cuerpo V2 engulfe rango V1 | Cuerpo cubre todo rango+mechas | Cierre más allá del rango V1 |
| **Pinzas** | Rangos similares, V2 cierra cerca del inicio de V1 | Rangos casi idénticos | Rangos similares |
| **Estrella** | 3 velas: hombro-cabeza-hombro | V3 cierra más allá del rango V1 | V3 cierra pasando 50% del rango V1 |
| **Falso rompimiento** | Precio CRUZA línea y cierra del otro lado | 1 vela que cruza y regresa | Precio debe cruzar la línea |

**Regla del 50%**: Al menos 50% del patrón debe estar del lado de rechazo de la línea.
**Stop**: Más allá del patrón O más allá de la línea, lo que sea MÁS LEJOS.

### 10.2 Gatillos de Continuación (entrada al PASAR la zona, sin esperar cierre)

| Gatillo | Descripción |
|---------|-------------|
| **Pullback perfecto** | Precio rompe, retesta línea exacta, continúa |
| **Pullback largo** | Reteste va MÁS ALLÁ de la línea (≥50% del lado de continuación) |
| **Pullback corto** | Reteste NO alcanza la línea (gap ≤ tamaño de corrección) |

---

## 11. CONVERGENCIA — Concepto Maestro

**"Convergencia es la palabra más importante del sistema."**

Set ideal (máxima calidad):
1. Zona Etapa 1
2. Patrón Etapa 2 en misma zona
3. Divergencia de volumen
4. Divergencia RSI
5. Estructura Elliott Wave

Con 3 de 5 factores = trade altamente confiable.

---

## 12. VOLUMEN

1. Volumen NO tiene color — mide transacciones, no dirección
2. Comparar volumen en puntos clave (pico a pico, valle a valle)
3. Volumen decreciente en picos sucesivos = reversión probable
4. Volumen igual o creciente = tendencia continúa
5. Volumen climático = señal de advertencia, NO de entrada
6. Compresión de volumen en lateral = breakout explosivo inminente

### El Patrón Choki (forma de H)
- Spike de volumen climático + segundo intento con volumen mucho menor + divergencia RSI
- = entrada de alta probabilidad de reversión

---

## 13. GESTIÓN DE CAPITAL

### Los 3 Roles
1. **Analista**: Lee el gráfico, detecta setups
2. **Gestor**: Controla dinero, protege capital
3. **Operador**: Ejecuta, sigue reglas

### Drawdown y Spread
- **Drawdown**: pérdida máxima aceptable. Al llegar → PARAR TODO
- **Spread** = Capital Inicial − Drawdown
- Spread se divide: 50% Colchón (emergencia) + 50% Capital Operativo

### Sistema de Objetivos (x2/x4)
- Primer objetivo: duplicar capital operativo (x2)
- Al lograr x2: liberar colchón, nuevo ciclo
- Múltiples capas de seguridad entre operador y drawdown

### Bloques de 10 Operaciones
- Capital por bloque es FIJO (no compound dentro del bloque)
- Compound solo ENTRE bloques
- Evaluar rendimiento después de cada bloque, no por trade individual

### Riesgo por Trade

| Nivel | Riesgo |
|-------|--------|
| Novato | 0.5% - 1% |
| Amateur | 1% - 2% |
| Avanzado | 3% - 5% |
| Mercenario | 5% - 10% (máximo absoluto) |

- Avanzar solo con ≥3 bloques consecutivos positivos

### Entradas Piramidales
- Agregar posición en cada nueva confirmación de estructura
- Mover TODOS los stops al último checkpoint
- Riesgo total de TODAS las posiciones piramidales ≤ riesgo de la posición original

---

## 14. TRAILING STOP POR ESTRUCTURA

- NUNCA usar trailing stop automático (porcentaje)
- Trail por estructura: mover stop al último checkpoint/estructura
- Usar Etapa 2 para gestionar stops
- Si señal contraria en Etapa 2 → mover stop o liquidar parcial

---

## 15. TRES FINALES EN UNA LÍNEA DE TENDENCIA

1. **Normal**: precio llega a zona, gatillo de reversión, cambia dirección
2. **Falla**: precio rompe sin pullback, re-entra → entrar al pullback de re-entrada
3. **Trampa**: gatillo de reversión, empieza a moverse, rompe línea (flush stops), regresa → entrar al pullback de re-entrada

**Defensa contra trampas**: SIEMPRE operar con pullback.

---

## 16. ELLIOTT WAVE (Integración)

- Banderas/cuñas de continuación: comunes en Onda 2
- Triángulos/banderines: comunes en Onda 4
- Cuñas: muy comunes en Onda 5
- Cuña en "5 de 5" = mejor trade del sistema
- Convergencia de frames: entrar en frame más bajo, salir en frame más alto → maximiza R:R

---

## 17. REGLAS PSICOLÓGICAS

- FOMO y FUD son el enemigo
- Revenge trading = PEOR enemigo
- Cuando no sabes qué hacer → la respuesta es NADA
- Solo operar dinero que puedes perder
- Nunca operar dinero de otros (al inicio)
- Errores no escritos se repiten → registrar TODOS

---

## 18. FASES DEL MERCADO

Ciclo: **Alcista → Distribución → Bajista → Acumulación → repetir**

Fases correctivas duran al menos tanto como las impulsivas, usualmente más.

---

## 19. ACELERACIÓN/DESACELERACIÓN DE CAJAS

- Cajas expandiéndose = tendencia ganando fuerza
- Cajas contrayéndose = tendencia perdiendo fuerza / agotamiento
- Cajas pequeñas frecuentes = probable cambio de tendencia
- Cajas grandes con correcciones pequeñas = tendencia fuerte

---

*Documento generado por Arthur. Confidencial. No divulgar.*
*Basado en 17 clases (~9000 líneas de transcripción)*
