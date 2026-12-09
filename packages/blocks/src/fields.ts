import { z } from "zod";

export const replicas = (fallback: number) =>
  z
    .number()
    .int()
    .min(1)
    .max(20)
    .default(fallback)
    .meta({ title: "Replicas", description: "Identical containers sharing the load. More replicas add capacity and survive single crashes." });

export const memoryMb = (fallback: number, min = 64) =>
  z
    .number()
    .int()
    .min(min)
    .max(16384)
    .default(fallback)
    .meta({ title: "Memory limit (MB)", description: "Hard container limit. Exceeding it gets the process killed (OOM).", group: "resources" });

export const logLevel = () =>
  z
    .enum(["DEBUG", "INFO", "WARNING", "ERROR"])
    .default("INFO")
    .meta({ title: "Log level", group: "advanced" });

export const pythonVersion = () =>
  z
    .enum(["3.12", "3.13"])
    .default("3.12")
    .meta({ title: "Python version", group: "advanced" });

export const hostPort = (fallback: number, title: string, description: string) =>
  z.number().int().min(1024).max(65535).default(fallback).meta({ title, description });
