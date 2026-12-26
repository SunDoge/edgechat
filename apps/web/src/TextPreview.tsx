import { useEffect, useState } from "react";
import { Button, Dialog, DialogTrigger, Heading, Modal, ModalOverlay } from "react-aria-components";
import { IconFileText, IconX } from "@tabler/icons-react";
import { ActionButton } from "./ui";

export function splitText(text: string) {
  const pages: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 32_000, text.length);
    if (end < text.length) {
      const line = start + text.slice(start, end).lastIndexOf("\n");
      if (line >= start + 24_000) end = line + 1;
      else if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    pages.push(text.slice(start, end));
    start = end;
  }
  return pages;
}

function Reader({ blob }: { blob: Blob }) {
  const [pages, setPages] = useState<string[]>();
  const [index, setIndex] = useState(0);
  useEffect(() => {
    let active = true;
    void blob.text().then((text) => { if (active) setPages(splitText(text)); })
      .catch(() => { if (active) setPages(["无法读取，请下载文件查看。"]); });
    return () => { active = false; };
  }, [blob]);
  return <>
    <pre key={index} tabIndex={0} className="min-h-0 flex-1 overflow-auto overscroll-contain whitespace-pre-wrap px-5 py-4 font-sans text-base/7 [overflow-wrap:anywhere]">{pages ? pages[index] ?? "空文件" : "正在读取…"}</pre>
    {pages && pages.length > 1 && <footer className="flex items-center justify-between border-t border-line p-3">
      <ActionButton variant="quiet" isDisabled={!index} onPress={() => setIndex(index - 1)}>上一页</ActionButton>
      <span aria-live="polite">{index + 1} / {pages.length}</span>
      <ActionButton variant="quiet" isDisabled={index + 1 === pages.length} onPress={() => setIndex(index + 1)}>下一页</ActionButton>
    </footer>}
  </>;
}

export function TextPreview({ name, size, open, blob, url, error }: {
  name: string; size: number; open(): Promise<void>; blob: Blob | null; url: string | null; error: string;
}) {
  return <DialogTrigger onOpenChange={(show) => { if (show) void open(); }}>
    <Button aria-label={`预览文本：${name}`} className="flex min-h-11 max-w-full items-center gap-2 rounded-lg bg-black/5 px-3 py-2 text-left text-sm">
      <IconFileText className="size-5 shrink-0" /><span className="min-w-0"><strong className="block truncate">{name}</strong>预览文本 · {Math.ceil(size / 1024)} KB</span>
    </Button>
    <ModalOverlay isDismissable className="fixed inset-0 z-60 grid place-items-center bg-black/50 p-3">
      <Modal className="h-[85dvh] w-full min-w-0 max-w-3xl rounded-2xl bg-white text-ink">
        <Dialog className="flex h-full flex-col outline-none">
          {({ close }) => <>
            <header className="flex items-center gap-3 border-b border-line px-4 py-2">
              <Heading slot="title" className="min-w-0 flex-1 truncate font-semibold">{name}</Heading>
              {url && <a href={url} download={name} className="py-3 text-brand">下载</a>}
              <ActionButton variant="icon" aria-label="关闭预览" onPress={close}><IconX /></ActionButton>
            </header>
            {blob ? <Reader blob={blob} /> : error ? <div role="alert" className="m-auto">{error}<ActionButton onPress={() => void open()}>重试</ActionButton></div> : <p role="status" className="m-auto">正在解密…</p>}
          </>}
        </Dialog>
      </Modal>
    </ModalOverlay>
  </DialogTrigger>;
}
