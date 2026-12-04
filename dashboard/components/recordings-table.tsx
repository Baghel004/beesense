"use client";

import { useState } from "react";
import JSZip from "jszip";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import { type WAVFile, getDownloadUrl, formatBytes } from "@/lib/api";

interface RecordingsTableProps {
  files: WAVFile[];
  loading: boolean;
  limit?: number;
  /** True total from /api/stats; `files` is only the newest 100 */
  totalCount?: number;
}

export function RecordingsTable({ files, loading, limit, totalCount }: RecordingsTableProps) {
  const [playing, setPlaying] = useState<string | null>(null);
  const [audio, setAudio] = useState<HTMLAudioElement | null>(null);
  const [zipProgress, setZipProgress] = useState<{ done: number; total: number } | null>(null);

  const sorted = [...files].sort(
    (a, b) => new Date(b.uploaded).getTime() - new Date(a.uploaded).getTime()
  );
  const display = limit ? sorted.slice(0, limit) : sorted;

  function handlePlay(file: WAVFile) {
    if (playing === file.key) {
      audio?.pause();
      setPlaying(null);
      setAudio(null);
      return;
    }

    audio?.pause();
    const a = new Audio(getDownloadUrl(file.key));
    a.play();
    a.onended = () => {
      setPlaying(null);
      setAudio(null);
    };
    setPlaying(file.key);
    setAudio(a);
  }

  async function handleDownloadAll() {
    if (zipProgress || !files.length) return;

    const allFiles = sorted;
    setZipProgress({ done: 0, total: allFiles.length });

    const zip = new JSZip();

    for (let i = 0; i < allFiles.length; i++) {
      try {
        const res = await fetch(getDownloadUrl(allFiles[i].key));
        const blob = await res.blob();
        zip.file(allFiles[i].name, blob);
      } catch {
        // skip failed files
      }
      setZipProgress({ done: i + 1, total: allFiles.length });
    }

    const zipBlob = await zip.generateAsync({ type: "blob" });
    const url = URL.createObjectURL(zipBlob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "beesense-recordings.zip";
    a.click();
    URL.revokeObjectURL(url);
    setZipProgress(null);
  }

  function formatDate(dateStr: string) {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    return d.toLocaleString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center justify-between text-base">
          <span>
            {limit
              ? "Recent Recordings"
              : totalCount !== undefined && totalCount > files.length
                ? `All Recordings (${totalCount.toLocaleString("en-IN")}) · showing newest ${files.length}`
                : `All Recordings (${(totalCount ?? files.length).toLocaleString("en-IN")})`}
          </span>
          {!limit && !loading && files.length > 0 && (
            <Button
              variant="outline"
              size="sm"
              onClick={handleDownloadAll}
              disabled={!!zipProgress}
            >
              {zipProgress
                ? `Zipping ${zipProgress.done}/${zipProgress.total}...`
                : `Download All as ZIP`}
            </Button>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="space-y-3">
            {Array.from({ length: limit ?? 5 }).map((_, i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </div>
        ) : display.length === 0 ? (
          <p className="py-8 text-center text-muted-foreground">
            No recordings yet
          </p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Filename</TableHead>
                  <TableHead>Date</TableHead>
                  <TableHead className="text-right">Size</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {display.map((file) => (
                  <TableRow key={file.key}>
                    <TableCell className="font-mono text-sm">
                      {file.name}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {formatDate(file.uploaded)}
                    </TableCell>
                    <TableCell className="text-right text-sm">
                      {formatBytes(file.size)}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex items-center justify-end gap-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handlePlay(file)}
                          className="h-8 px-2"
                        >
                          {playing === file.key ? "⏹ Stop" : "▶ Play"}
                        </Button>
                        <a
                          href={getDownloadUrl(file.key)}
                          download={file.name}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex h-8 items-center rounded-md px-2 text-sm font-medium hover:bg-accent hover:text-accent-foreground"
                        >
                          ↓ Download
                        </a>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
