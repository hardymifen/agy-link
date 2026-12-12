import test from "node:test";
import assert from "node:assert/strict";
import { parseBtwPrompt } from "../src/utils/btw-utils.ts";

test("parseBtwPrompt matches /btw at start, end, and mid-sentence including CJK adjacency", () => {
  assert.deepEqual(parseBtwPrompt("/btw 这段逻辑有风险吗？"), {
    isBtw: true,
    question: "这段逻辑有风险吗？"
  });

  assert.deepEqual(
    parseBtwPrompt("Windows 客户端现在在运行中，但PWA 显示还是离线状态 /btw"),
    {
      isBtw: true,
      question: "Windows 客户端现在在运行中，但PWA 显示还是离线状态"
    }
  );

  assert.deepEqual(parseBtwPrompt("Windows客户端离线了/btw"), {
    isBtw: true,
    question: "Windows客户端离线了"
  });

  assert.deepEqual(parseBtwPrompt("离线了？/btw"), {
    isBtw: true,
    question: "离线了？"
  });

  assert.deepEqual(parseBtwPrompt("顺便问下 /btw 端口是多少"), {
    isBtw: true,
    question: "顺便问下 端口是多少"
  });

  assert.deepEqual(parseBtwPrompt("/BTW 帮我查一下日志"), {
    isBtw: true,
    question: "帮我查一下日志"
  });

  assert.deepEqual(parseBtwPrompt("  /btw   "), {
    isBtw: true,
    question: ""
  });
});

test("parseBtwPrompt ignores file paths, URLs, other commands, and normal messages", () => {
  assert.deepEqual(parseBtwPrompt("请检查 src/btw/index.ts 文件"), {
    isBtw: false,
    question: ""
  });
  assert.deepEqual(parseBtwPrompt("/Users/foo/btw 是什么"), {
    isBtw: false,
    question: ""
  });
  assert.deepEqual(parseBtwPrompt("打开 https://example.com/btw 看看"), {
    isBtw: false,
    question: ""
  });
  assert.deepEqual(parseBtwPrompt("看看 a/btw.ts 里面"), {
    isBtw: false,
    question: ""
  });
  assert.deepEqual(parseBtwPrompt("/btw-extra 测试"), {
    isBtw: false,
    question: ""
  });
  assert.deepEqual(parseBtwPrompt("正常发一句消息"), {
    isBtw: false,
    question: ""
  });
});
