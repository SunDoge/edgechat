import { MAX_MESSAGE_TEXT_LENGTH } from "@edgechat/message-content";
import { MAX_ATTACHMENT_PLAINTEXT_BYTES, MAX_MESSAGE_ATTACHMENTS, MAX_MESSAGE_ATTACHMENT_PLAINTEXT_BYTES } from "@edgechat/protocol";

export function prepareOutgoingMessage(text: string, files: File[], pending: boolean) {
  const content = text.trim();
  if (content.length <= MAX_MESSAGE_TEXT_LENGTH) return { content, files };
  const warning = `消息超过 ${MAX_MESSAGE_TEXT_LENGTH} 个字符的上限。`;
  if (pending) return { error: warning + "对方接受消息请求后才能发送文件，请缩短文字。" };
  if (files.length >= MAX_MESSAGE_ATTACHMENTS) return { error: warning + "请先移除一个附件，为文本文件留出位置。" };
  const file = new File([text], "消息.txt", { type: "text/plain" });
  if (file.size > MAX_ATTACHMENT_PLAINTEXT_BYTES) return { error: warning + "文本文件超过 25 MB，请分段发送。" };
  if (files.reduce((total, item) => total + item.size, file.size) > MAX_MESSAGE_ATTACHMENT_PLAINTEXT_BYTES) {
    return { error: warning + "加上文本文件后附件总大小超过 100 MB，请分开发送。" };
  }
  if (!window.confirm(warning + "是否将全文作为文本文件（消息.txt）发送？")) return null;
  return { content: "", files: [...files, file] };
}
