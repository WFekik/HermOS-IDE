"use client";

import type { ComponentType } from "react";
import { Plug, Puzzle, Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  resolveIntegrationBrand,
  type IntegrationBrand,
  type IntegrationBrandHints,
} from "@/lib/integration-brands";
import {
  AmazonLogo,
  AnthropicLogo,
  GoogleLogo,
  HuggingFaceLogo,
  MicrosoftLogo,
  OpenAILogo,
  PerplexityLogo,
} from "@/components/brand/provider-logo";

interface SvgLogoProps {
  size?: number;
  className?: string;
}

export function GitHubLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className={cn("shrink-0 text-slate-900 dark:text-slate-100", className)} aria-hidden>
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}

export function SlackLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className={cn("shrink-0", className)} aria-hidden>
      <path fill="#E01E5A" d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313z" />
      <path fill="#36C5F0" d="M8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312z" />
      <path fill="#2EB67D" d="M18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312z" />
      <path fill="#ECB22E" d="M15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z" />
    </svg>
  );
}

export function LinearLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="#5E6AD2" className={cn("shrink-0", className)} aria-hidden>
      <path d="M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z" />
    </svg>
  );
}

export function DiscordLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="#5865F2" className={cn("shrink-0", className)} aria-hidden>
      <path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.028zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z" />
    </svg>
  );
}

export function NotionLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className={cn("shrink-0 text-slate-900 dark:text-slate-100", className)} aria-hidden>
      <path d="M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933z" />
    </svg>
  );
}

export function FigmaLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className={cn("shrink-0", className)} aria-hidden>
      <path fill="#0ACF83" d="M8.5 24A3.5 3.5 0 0 0 12 20.5V17H8.5a3.5 3.5 0 0 0 0 7z" />
      <path fill="#A259FF" d="M5 12.5A3.5 3.5 0 0 1 8.5 9H12v7H8.5A3.5 3.5 0 0 1 5 12.5z" />
      <path fill="#F24E1E" d="M5 4.5A3.5 3.5 0 0 1 8.5 1H12v7H8.5A3.5 3.5 0 0 1 5 4.5z" />
      <path fill="#FF7262" d="M12 1h3.5a3.5 3.5 0 1 1 0 7H12V1z" />
      <path fill="#1ABCFE" d="M19 12.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0z" />
    </svg>
  );
}

export function PostgresLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <path d="M12 2.2c-4.7 0-8.4 3-8.4 7.3 0 3.4 1.6 6.2 4.1 7.6-.3 1.4.1 2.9 1.3 3.7 1.3.9 2.9.6 3.7-.6.8.1 1.7.1 2.5-.1 1.2 1.2 3.1 1.2 4-.1.7-1.1.4-2.5-.4-3.6 1.1-1.6 1.6-3.9 1.6-6.9 0-4.3-3.7-7.3-8.4-7.3z" fill="#336791" />
      <circle cx="9.2" cy="9.8" r="1.2" fill="#FFFFFF" />
      <circle cx="14.8" cy="9.8" r="1.2" fill="#FFFFFF" />
      <path d="M12 11.4v5.8c0 1.4 1 2.5 2.4 2.5.9 0 1.7-.5 2.1-1.3" stroke="#FFFFFF" strokeWidth="1.6" strokeLinecap="round" fill="none" />
    </svg>
  );
}

export function SqliteLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <rect x="3" y="3" width="18" height="18" rx="4" fill="#0F80CC" />
      <path d="M15.8 6.2c-2.6 1.2-5 4.3-6.2 8.2-.4 1.3-.6 2.5-.6 3.6 1.2-1.8 2.9-3.9 4.9-5.8 1.5-1.5 2.5-3.4 1.9-6z" fill="#FFFFFF" />
    </svg>
  );
}

export function RedisLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <path d="M12 15.5l9-4.5v3l-9 4.5-9-4.5v-3l9 4.5z" fill="#912626" />
      <path d="M12 11.8l9-4.4v3L12 14.8 3 10.4v-3l9 4.4z" fill="#C6302B" />
      <path d="M12 3l9 4.4-9 4.4-9-4.4L12 3z" fill="#DC382D" />
      <circle cx="12" cy="7.4" r="1.4" fill="#FFFFFF" />
    </svg>
  );
}

export function MongoLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <path d="M12.3 2c-.6 1.4-4.8 4.9-4.8 10.4 0 4.3 2.8 7 4.2 8.2l.3 1.4h.6l.3-1.4c1.4-1.2 4.2-3.9 4.2-8.2C17.1 6.9 12.9 3.4 12.3 2z" fill="#47A248" />
      <path d="M12 5.2v15.4" stroke="#B7E4C7" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

export function MysqlLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <ellipse cx="12" cy="6.5" rx="7.5" ry="3" fill="#00758F" />
      <path d="M4.5 6.5v5c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3v-5" stroke="#00758F" strokeWidth="2" />
      <path d="M4.5 12v5c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3v-5" stroke="#F29111" strokeWidth="2" />
    </svg>
  );
}

export function SupabaseLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <path d="M13.5 21.6c-.5.7-1.6.3-1.6-.6V13h8.4c1.1 0 1.7 1.2 1 2.1l-7.8 6.5z" fill="#3ECF8E" />
      <path d="M10.5 2.4c.5-.7 1.6-.3 1.6.6V11H3.7c-1.1 0-1.7-1.2-1-2.1l7.8-6.5z" fill="#3ECF8E" fillOpacity="0.82" />
    </svg>
  );
}

export function StripeLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <rect x="2" y="2" width="20" height="20" rx="4.5" fill="#635BFF" />
      <path d="M11.6 9.5c0-.7.6-1 1.5-1 1.3 0 2.9.4 4.1 1V6.3C15.9 5.8 14.5 5.5 13 5.5c-3.4 0-5.7 1.8-5.7 4.7 0 4.6 6.3 3.9 6.3 5.9 0 .8-.7 1.1-1.7 1.1-1.5 0-3.3-.6-4.7-1.4v3.2c1.5.7 3.1 1 4.7 1 3.5 0 5.9-1.7 5.9-4.7 0-5-6.2-4.1-6.2-5.8z" fill="#FFFFFF" />
    </svg>
  );
}

export function SentryLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className={cn("shrink-0 text-[#362D59] dark:text-[#A792FF]", className)} aria-hidden>
      <path d="M13.91 2.502a2.19 2.19 0 0 0-3.79 0L6.688 8.44c3.417 1.71 5.844 5.052 6.235 9.018h2.668c-.39-5.34-3.78-9.826-8.46-11.58l2.99-5.174a.19.19 0 0 1 .328 0l8.78 15.207a.19.19 0 0 1-.164.285h-2.55a12.3 12.3 0 0 1 .016 2h2.534a2.19 2.19 0 0 0 1.895-3.285L13.91 2.502zm-9.4 9.726l-1.91 3.308a2.19 2.19 0 0 0 1.896 3.285h3.112a9.6 9.6 0 0 0-.227-2H4.496a.19.19 0 0 1-.164-.285l1.132-1.96a7.3 7.3 0 0 1 3.927 4.245h2.08a9.3 9.3 0 0 0-6.962-6.593z" />
    </svg>
  );
}

export function CloudflareLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <path d="M16.5 16.5H6.2a3.2 3.2 0 0 1-.4-6.38A4.6 4.6 0 0 1 14.6 8.9a3.3 3.3 0 0 1 2.4 1.05" fill="#F38020" />
      <path d="M17.2 10.6a2.9 2.9 0 0 1 4.1 2.65c0 1.8-1.45 3.25-3.25 3.25H16.5l.7-5.9z" fill="#FAAE40" />
    </svg>
  );
}

export function VercelLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className={cn("shrink-0 text-slate-900 dark:text-slate-100", className)} aria-hidden>
      <path d="M12 2L24 22H0L12 2z" />
    </svg>
  );
}

export function DockerLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="#2496ED" className={cn("shrink-0", className)} aria-hidden>
      <path d="M13 6h2.2v2.2H13V6zm-2.8 0h2.2v2.2h-2.2V6zm0 2.8h2.2V11h-2.2V8.8zm-2.8 0h2.2V11H7.4V8.8zm-2.8 0h2.2V11H4.6V8.8zM13 8.8h2.2V11H13V8.8zM10.2 3.2h2.2v2.2h-2.2V3.2zm13.3 6.5c-.6-.4-1.8-.6-2.9-.3-.1-.9-.7-1.8-1.5-2.4l-.4-.3-.3.4c-.5.8-.7 2-.5 3 .1.5.3.9.6 1.3-.4.2-.9.3-1.5.3H1.5c-.2 1.8.2 3.6 1.2 5 1.3 1.9 3.4 2.8 6.2 2.8 5.4 0 9.4-2.5 11.3-7 .8 0 2.4 0 3.2-1.6l.1-.3-.4-.3z" />
    </svg>
  );
}

export function KubernetesLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <path d="M12 2l8.2 4.7v9.4L12 21l-8.2-4.9V6.7L12 2z" fill="#326CE5" />
      <circle cx="12" cy="11.5" r="3.4" stroke="#FFFFFF" strokeWidth="1.6" />
      <path d="M12 5.4v2.6M12 15v2.6M6.8 8.5l2.3 1.3M14.9 13.2l2.3 1.3M6.8 14.5l2.3-1.3M14.9 9.8l2.3-1.3" stroke="#FFFFFF" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

export function PlaywrightLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <path d="M3.5 7.5c0-1.1 3-2 6-1.2 1.1.3 1.8 1 1.8 2v4.7c0 3.3-2 5.8-4.5 5.8S2.3 16.3 2.3 13l1.2-5.5z" fill="#E2574C" />
      <path d="M10.5 6.8c0-1.1 3.7-2.2 7.5-1.2 2 .5 3.6 1.5 3.6 2.8v4.2c0 4.2-2.7 7.4-6 7.4s-5.1-3.2-5.1-7.4V6.8z" fill="#2EAD33" />
      <path d="M13.2 14.2c1.2 1.2 3.4 1.2 4.6 0" stroke="#FFFFFF" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="13.8" cy="10.8" r="1" fill="#FFFFFF" />
      <circle cx="17.2" cy="10.8" r="1" fill="#FFFFFF" />
    </svg>
  );
}

export function PuppeteerLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <path d="M5 4l14 4v9c0 3-3.1 5-7 5s-7-2-7-5V4z" fill="#00D8A2" />
      <circle cx="9.2" cy="11.5" r="1.4" fill="#0B3B32" />
      <circle cx="14.8" cy="11.5" r="1.4" fill="#0B3B32" />
      <path d="M9 16c1.8 1.2 4.2 1.2 6 0" stroke="#0B3B32" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

export function BraveLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <path d="M12 2L5 4.8 3.5 11l3.2 8.2L12 22l5.3-2.8L20.5 11 19 4.8 12 2z" fill="#FB542B" />
      <path d="M12 6l-4 2.5 1.2 4.2L12 15l2.8-2.3L16 8.5 12 6z" fill="#FFFFFF" />
      <path d="M12 9.2l-1.6 1.2.6 2.1L12 13.4l1-.9.6-2.1L12 9.2z" fill="#FB542B" />
    </svg>
  );
}

export function Context7Logo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <rect x="2.5" y="2.5" width="19" height="19" rx="4.5" fill="#059669" />
      <path d="M7.5 8h9l-4.5 9" stroke="#FFFFFF" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="8" cy="15.5" r="1.4" fill="#A7F3D0" />
    </svg>
  );
}

export function AtlassianLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <path d="M7.7 11.4c-.3-.4-.8-.3-1 .1L2.2 20.5c-.2.5.1 1 .6 1h6.3c.3 0 .5-.2.6-.4 1.3-2.7.5-6.9-2-9.7z" fill="#2684FF" />
      <path d="M11.6 2.8c-1.5 2.4-1.6 5.6-.3 8.3l4.6 9.9c.1.3.4.5.7.5h6.1c.5 0 .8-.5.6-1L12.7 2.8c-.2-.5-.9-.5-1.1 0z" fill="#0052CC" />
    </svg>
  );
}

export function GoogleDriveLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className={cn("shrink-0", className)} aria-hidden>
      <path fill="#0066DA" d="M8.3 3.5l3.7 6.4-6.1 10.6H2.2L8.3 3.5z" />
      <path fill="#00AC47" d="M15.7 3.5H8.3l7.4 12.8h7.4L15.7 3.5z" />
      <path fill="#EA4335" d="M5.9 20.5l3.7-6.4h12.2l-3.7 6.4H5.9z" />
      <path fill="#FFBA00" d="M12 9.9l3.7-6.4 3.7 6.4-3.7 6.4L12 9.9z" />
    </svg>
  );
}

export function GmailLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className={cn("shrink-0", className)} aria-hidden>
      <path fill="#EA4335" d="M4 6.5l8 6 8-6V19a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 19V6.5z" />
      <path fill="#FBBC05" d="M4 6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5v1.3l-8 5.7-8-5.7V6.5z" />
      <path fill="#34A853" d="M17.5 20.5H20a1 1 0 0 0 1-1V8l-3.5 2.6v9.9z" />
      <path fill="#4285F4" d="M6.5 20.5H4a1 1 0 0 1-1-1V8l3.5 2.6v9.9z" />
    </svg>
  );
}

export function DatadogLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <rect x="2.5" y="2.5" width="19" height="19" rx="4" fill="#632CA6" />
      <path d="M8 7.5h4.2c3.1 0 5.1 1.8 5.1 4.5s-2 4.5-5.1 4.5H8v-9zm2.6 2.1v4.8h1.5c1.6 0 2.6-.9 2.6-2.4s-1-2.4-2.6-2.4h-1.5z" fill="#FFFFFF" />
    </svg>
  );
}

export function FirecrawlLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <path d="M12.2 2c.7 3-1 5.2-2.6 6.8C8 10.4 7 12 7 14a5 5 0 0 0 10 0c0-2.1-.9-4.1-2.2-5.4-.1 1.4-.9 2.4-1.8 2.8.8-2.4.7-6.6-.8-9.4z" fill="#FF4F00" />
      <path d="M12 19a2.8 2.8 0 0 0 2.8-2.8c0-1.3-.9-2.5-2.1-3.3-.6 1.2-1.8 1.9-2.3 2.7-.2.2-.3.5-.3.8A2.8 2.8 0 0 0 12 19z" fill="#FFB800" />
    </svg>
  );
}

export function ZapierLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="#FF4F00" className={cn("shrink-0", className)} aria-hidden>
      <path d="M10.5 3h3v6.4l4.5-4.5 2.1 2.1-4.5 4.5H22v3h-6.4l4.5 4.5-2.1 2.1-4.5-4.5V22h-3v-6.4l-4.5 4.5-2.1-2.1 4.5-4.5H2v-3h6.4L3.9 7 6 4.9l4.5 4.5V3z" />
    </svg>
  );
}

export function GitLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <rect x="3.5" y="3.5" width="17" height="17" rx="3" transform="rotate(45 12 12)" fill="#F05032" />
      <path d="M9.3 6.7l5.4 5.4M12 9.4v5.7" stroke="#FFFFFF" strokeWidth="1.7" strokeLinecap="round" />
      <circle cx="12" cy="9.4" r="1.4" fill="#FFFFFF" />
      <circle cx="12" cy="15.3" r="1.4" fill="#FFFFFF" />
      <circle cx="15" cy="12.4" r="1.4" fill="#FFFFFF" />
    </svg>
  );
}

export function FilesystemLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <path d="M3 6.5A2 2 0 0 1 5 4.5h4.3l2 2H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-11z" fill="#0EA5E9" />
      <path d="M3 9.5h18v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-8z" fill="#38BDF8" />
    </svg>
  );
}

export function MemoryLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <path d="M6.5 8.5L12 5l5.5 3.5v7L12 19l-5.5-3.5v-7z" stroke="#8B5CF6" strokeWidth="1.7" strokeLinejoin="round" />
      <path d="M6.5 8.5L12 12m5.5-3.5L12 12m0 0v7" stroke="#A78BFA" strokeWidth="1.5" />
      <circle cx="12" cy="5" r="2" fill="#8B5CF6" />
      <circle cx="6.5" cy="8.5" r="2" fill="#A78BFA" />
      <circle cx="17.5" cy="8.5" r="2" fill="#A78BFA" />
      <circle cx="12" cy="12" r="2.2" fill="#7C3AED" />
      <circle cx="12" cy="19" r="2" fill="#8B5CF6" />
    </svg>
  );
}

export function SequentialThinkingLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <rect x="3" y="3" width="18" height="18" rx="4.5" fill="#F59E0B" fillOpacity="0.16" stroke="#F59E0B" strokeWidth="1.6" />
      <circle cx="7.5" cy="8.5" r="1.5" fill="#F59E0B" />
      <path d="M11 8.5h6" stroke="#F59E0B" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="7.5" cy="12" r="1.5" fill="#F59E0B" />
      <path d="M11 12h4.5" stroke="#F59E0B" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="7.5" cy="15.5" r="1.5" fill="#F59E0B" />
      <path d="M11 15.5h5.5" stroke="#F59E0B" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

export function WebhookLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn("shrink-0", className)} aria-hidden>
      <circle cx="12" cy="6.5" r="3" stroke="#06B6D4" strokeWidth="2" />
      <circle cx="6.5" cy="16.5" r="3" stroke="#06B6D4" strokeWidth="2" />
      <circle cx="17.5" cy="16.5" r="3" stroke="#06B6D4" strokeWidth="2" />
      <path d="M10.4 9.1L8 13.9M13.6 9.1l2.4 4.8M9.5 16.5h5" stroke="#06B6D4" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

/** Model Context Protocol official-style mark */
export function McpOfficialLogo({ size = 16, className }: SvgLogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={cn("shrink-0 text-slate-900 dark:text-slate-100", className)} aria-hidden>
      <path d="M3.5 12.2l6.2-6.2a2.8 2.8 0 0 1 4 4l-4.2 4.2" />
      <path d="M9.5 14.2l4.2-4.2a2.8 2.8 0 0 1 4 4l-6.2 6.2a2 2 0 0 1-2.8 0" />
      <path d="M15.8 18.2l1.8 1.8" />
    </svg>
  );
}

const INTEGRATION_LOGO_MAP = {
  github: GitHubLogo,
  slack: SlackLogo,
  linear: LinearLogo,
  discord: DiscordLogo,
  notion: NotionLogo,
  figma: FigmaLogo,
  postgres: PostgresLogo,
  sqlite: SqliteLogo,
  redis: RedisLogo,
  mongodb: MongoLogo,
  mysql: MysqlLogo,
  supabase: SupabaseLogo,
  stripe: StripeLogo,
  sentry: SentryLogo,
  cloudflare: CloudflareLogo,
  vercel: VercelLogo,
  docker: DockerLogo,
  kubernetes: KubernetesLogo,
  playwright: PlaywrightLogo,
  puppeteer: PuppeteerLogo,
  brave: BraveLogo,
  context7: Context7Logo,
  atlassian: AtlassianLogo,
  google: GoogleLogo,
  "google-drive": GoogleDriveLogo,
  gmail: GmailLogo,
  aws: AmazonLogo,
  microsoft: MicrosoftLogo,
  huggingface: HuggingFaceLogo,
  datadog: DatadogLogo,
  firecrawl: FirecrawlLogo,
  perplexity: PerplexityLogo,
  zapier: ZapierLogo,
  git: GitLogo,
  openai: OpenAILogo,
  anthropic: AnthropicLogo,
  filesystem: FilesystemLogo,
  memory: MemoryLogo,
  "sequential-thinking": SequentialThinkingLogo,
  webhook: WebhookLogo,
  mcp: McpOfficialLogo,
} as const satisfies Record<Exclude<IntegrationBrand, "neutral">, ComponentType<SvgLogoProps>>;

export interface IntegrationLogoProps extends IntegrationBrandHints {
  brand?: IntegrationBrand;
  size?: number;
  className?: string;
}

/**
 * Renders the real vector brand logo for an MCP server, plugin, or skill.
 * Falls back to a clean typed icon when no known brand matches.
 */
export function IntegrationLogo({
  brand,
  size = 16,
  className,
  kind,
  ...hints
}: IntegrationLogoProps) {
  const resolved = brand ?? resolveIntegrationBrand({ ...hints, kind });
  const Logo = resolved === "neutral" ? undefined : INTEGRATION_LOGO_MAP[resolved];
  if (!Logo) {
    if (kind === "skill") {
      return <Sparkles size={size} className={cn("shrink-0 text-brand", className)} aria-hidden />;
    }
    if (kind === "plugin") {
      return <Puzzle size={size} className={cn("shrink-0 text-brand", className)} aria-hidden />;
    }
    return <Plug size={size} className={cn("shrink-0 text-muted-foreground", className)} aria-hidden />;
  }
  return <Logo size={size} className={className} />;
}
