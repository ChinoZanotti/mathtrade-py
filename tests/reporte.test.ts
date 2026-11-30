import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTrades } from '../supabase/functions/_shared/matcher.ts';
import { family, normTitle, writeReport, type ReportItem } from '../scripts/reporte.ts';

test('normTitle ignora acentos, paréntesis, años y ediciones', () => {
  assert.equal(normTitle('Catán (2015)'), 'catan');
  assert.equal(normTitle('CATAN: Edición 2015'), normTitle('Catan edicion'));
  assert.equal(normTitle('Azul – Segunda Edición'), 'azul');
  assert.equal(family('Catan: Navegantes'), 'catan');
  assert.notEqual(normTitle('Catan: Navegantes'), normTitle('Catan'));
});

test('el reporte detecta cada tipo de problema', () => {
  const it = (id: string, owner: string, bggId: number, title: string, wants: string[] = []): ReportItem => ({
    id, owner, ownerName: owner, bggId, title, condition: 'buen_estado', language: 'Español', wants,
  });
  const items: ReportItem[] = [
    // Ana da A1 y A2 y recibe dos "Catan" con distinto id de BGG (no detectados como copias).
    it('A1', 'Ana', 1, 'Azul', ['B1']),
    it('A2', 'Ana', 2, 'Dixit', ['C1']),
    it('B1', 'Beto', 13, 'Catan', ['A1']),
    it('C1', 'Caro', 9999, 'Catan (2015)', ['A2']),
    // Dani se queda su Pandemic y recibe otro Pandemic.
    it('D1', 'Dani', 30549, 'Pandemic', []),
    it('D2', 'Dani', 5, 'Hanabi', ['E1']),
    it('E1', 'Eva', 30549, 'Pandemic', ['D2']),
    // Fede marcó opciones pero nadie quiere su juego.
    it('F1', 'Fede', 7, 'Uno', ['A1']),
  ];
  const result = findTrades(items.map((i) => ({ id: i.id, owner: i.owner, wants: i.wants.map((id) => ({ id })), group: String(i.bggId) })));
  const path = join(mkdtempSync(join(tmpdir(), 'reporte-')), 'reporte.md');
  const counts = new Map(writeReport(path, { eventTitle: 'Prueba', items, result }));
  assert.equal(counts.get('Errores de consistencia'), 0);
  assert.equal(counts.get('Posibles copias con distinto id de BGG (catálogo)'), 1); // solo Catan: los Pandemic comparten id
  assert.equal(counts.get('Recibiría dos juegos con el mismo nombre'), 1);
  assert.equal(counts.get('Recibe un juego igual a uno que se queda'), 1);
  assert.equal(counts.get('Personas con juegos sin opciones elegidas'), 1);
  assert.equal(counts.get('Personas que no consiguen ningún intercambio'), 1);
  const md = readFileSync(path, 'utf8');
  assert.match(md, /Ana recibe \*\*Catan/);
  assert.match(md, /Dani recibe \*\*Pandemic/);
});

test('el reporte marca como error dos copias con el mismo id de BGG', () => {
  const it = (id: string, owner: string, bggId: number, title: string): ReportItem => ({
    id, owner, ownerName: owner, bggId, title, condition: 'nuevo', language: 'Español', wants: [],
  });
  const items = [it('A1', 'Ana', 1, 'Azul'), it('A2', 'Ana', 2, 'Dixit'), it('B1', 'Beto', 13, 'Catan'), it('C1', 'Caro', 13, 'Catan')];
  items[0].wants = ['B1'];
  items[1].wants = ['C1'];
  items[2].wants = ['A1'];
  items[3].wants = ['A2'];
  // Resultado SIN protección (sin group): Ana recibe los dos Catan.
  const result = findTrades(items.map((i) => ({ id: i.id, owner: i.owner, wants: i.wants.map((id) => ({ id })) })));
  const path = join(mkdtempSync(join(tmpdir(), 'reporte-')), 'reporte.md');
  const counts = new Map(writeReport(path, { eventTitle: 'Prueba', items, result }));
  assert.equal(counts.get('Errores de consistencia'), 1);
});
