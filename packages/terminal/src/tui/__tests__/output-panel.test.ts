import { expect, test } from "bun:test";
import { OutputPanel } from "../output-panel.js";
import { ScreenManager } from "../screen.js";

function fullPanel(): OutputPanel {
  const panel = new OutputPanel();
  panel.setBounds({ x: 1, y: 1, width: 60, height: 5 });
  for (let i = 0; i < 20; i++) panel.writeStatus(`linea ${i}`);
  return panel;
}

test("con la pantalla llena se ve lo que se esta escribiendo", () => {
  const panel = fullPanel();
  panel.startStream();
  panel.appendToken("la respuesta");
  expect(panel.render()).toContain("la respuesta");
  panel.endStream();
  expect(panel.render()).toContain("la respuesta");
});

test("la ultima fila del panel no queda debajo del separador de la entrada", () => {
  const screen = new ScreenManager();
  const output = screen.getOutputBounds();
  const separator = screen.getInputBounds().y - 1;
  expect(output.y + output.height).toBe(separator);
});
