import React from "react";
import { Controller, type Control } from "react-hook-form";

import { Form, Input, Select, SelectItem } from "@heroui/react";

interface ProxySettingsProps {
  control: Control<AppSettings>;
}

const PROXY_TYPE_OPTIONS: { key: ProxyType; label: string }[] = [
  { key: "none", label: "不使用代理" },
  { key: "http", label: "HTTP 代理" },
  { key: "socks4", label: "SOCKS4 代理" },
  { key: "socks5", label: "SOCKS5 代理" },
];

const PROXY_INPUT_CLASS_NAMES = {
  base: "min-w-0",
  inputWrapper: "min-w-0",
  innerWrapper: "min-w-0",
  input: "min-w-0",
};

function isGithubPrefix(value: string) {
  if (!value) return true;
  if (!/^https?:\/\/[^/]/i.test(value) || /[\s?#\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return !url.username && !url.password && (url.protocol === "https:" || local);
  } catch {
    return false;
  }
}

const GithubProxyInput = ({ value, onChange }: { value: string; onChange: (url: string) => void }) => {
  const [draft, setDraft] = React.useState(value);
  const [invalid, setInvalid] = React.useState(false);
  const save = (text: string) => {
    const prefix = text.trim();
    if (!isGithubPrefix(prefix)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setDraft(prefix);
    if (prefix !== value) onChange(prefix);
  };

  return (
    <div className="w-full max-w-xl min-w-0 space-y-1">
      <Input
        isClearable
        label="GitHub 加速链接"
        labelPlacement="outside"
        placeholder="https://mirror.example.com/"
        classNames={PROXY_INPUT_CLASS_NAMES}
        inputMode="url"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck="false"
        value={draft}
        isInvalid={invalid}
        errorMessage="链接未保存。请填写 HTTPS 加速前缀，去掉账号、密码和查询参数。"
        description="检查更新和下载安装包时使用。请填写支持 GitHub API 和文件下载的可信加速前缀，留空使用原地址。"
        onValueChange={text => {
          setInvalid(false);
          setDraft(text);
        }}
        onBlur={event => save(event.target.value)}
        onClear={() => save("")}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
      />
    </div>
  );
};

const ProxySettings: React.FC<ProxySettingsProps> = ({ control }) => {
  return (
    <Form className="w-full max-w-full min-w-0 space-y-6 @max-[36rem]/settings-page:items-stretch">
      <Controller
        control={control}
        name="proxySettings"
        render={({ field }) => {
          const value = field.value ?? {
            type: "none" as ProxyType,
            host: "",
            port: undefined,
            username: "",
            password: "",
          };

          const setProxy = (patch: Partial<ProxySettings>) => {
            field.onChange({
              ...value,
              ...patch,
            });
          };

          const showPassword = value.type === "http" || value.type === "socks5";

          return (
            <div className="max-w-full min-w-0 space-y-4 @max-[36rem]/settings-page:w-full">
              <div className="settings-row-control w-[240px] max-w-full min-w-0 @max-[36rem]/settings-page:w-full">
                <Select
                  disallowEmptySelection
                  aria-label="代理类型"
                  classNames={{
                    base: "min-w-0",
                    trigger: "min-w-0",
                  }}
                  selectedKeys={new Set([value.type])}
                  onSelectionChange={keys => {
                    const next = Array.from(keys)[0] as ProxyType | undefined;
                    setProxy({
                      type: next ?? "none",
                    });
                  }}
                >
                  {PROXY_TYPE_OPTIONS.map(option => (
                    <SelectItem key={option.key}>{option.label}</SelectItem>
                  ))}
                </Select>
              </div>

              {(value.type === "http" || value.type === "socks4" || value.type === "socks5") && (
                <>
                  <div className="grid grid-cols-2 gap-4 @max-[36rem]/settings-page:grid-cols-1 @max-[36rem]/settings-page:gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="text-sm text-zinc-500">主机</div>
                      <Input
                        classNames={PROXY_INPUT_CLASS_NAMES}
                        placeholder="主机"
                        value={value.host ?? ""}
                        onValueChange={v => setProxy({ host: v })}
                      />
                    </div>
                    <div className="min-w-0 space-y-1">
                      <div className="text-sm text-zinc-500">端口</div>
                      <Input
                        classNames={PROXY_INPUT_CLASS_NAMES}
                        placeholder="端口"
                        inputMode="numeric"
                        value={value.port ? String(value.port) : ""}
                        onValueChange={v => {
                          const trimmed = v.trim();
                          const num = Number(trimmed);
                          setProxy({ port: Number.isFinite(num) && num > 0 ? num : undefined });
                        }}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-4 @max-[36rem]/settings-page:grid-cols-1 @max-[36rem]/settings-page:gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="text-sm text-zinc-500">用户名</div>
                      <Input
                        classNames={PROXY_INPUT_CLASS_NAMES}
                        placeholder="用户名"
                        value={value.username ?? ""}
                        onValueChange={v => setProxy({ username: v })}
                      />
                    </div>
                    {showPassword && (
                      <div className="min-w-0 space-y-1">
                        <div className="text-sm text-zinc-500">密码</div>
                        <Input
                          classNames={PROXY_INPUT_CLASS_NAMES}
                          placeholder="密码"
                          type="password"
                          value={value.password ?? ""}
                          onValueChange={v => setProxy({ password: v })}
                        />
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          );
        }}
      />
      <Controller
        control={control}
        name="githubProxyUrl"
        render={({ field }) => <GithubProxyInput value={field.value ?? ""} onChange={field.onChange} />}
      />
    </Form>
  );
};

export default ProxySettings;
