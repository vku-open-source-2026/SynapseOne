// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
// Copyright 2026 SynapseOne Contributors
// Licensed under the Apache License, Version 2.0 (the "License");
// SynapseOne Go SDK — gateway + IAM + workflow client (net/http only, no deps).
package synapseone

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// DefaultBaseURL is the default public API gateway URL.
const DefaultBaseURL = "https://api.synapseone.space"

// DefaultTimeout matches the SDK-wide 15s default; long routes override it.
const DefaultTimeout = 15 * time.Second

// InferenceTimeout matches the gateway /v1/inference route budget.
const InferenceTimeout = 120 * time.Second

// WebhookTimeout matches the gateway /webhook route budget.
const WebhookTimeout = 300 * time.Second

// DefaultMaxJSONBytes caps JSON/text responses (enforced while reading).
const DefaultMaxJSONBytes int64 = 8 << 20

// DefaultMaxBinaryBytes caps object downloads. It matches the production OCS
// 128 MiB object limit, so a valid maximum-size object still fits.
const DefaultMaxBinaryBytes int64 = 128 << 20

// DefaultMaxRedirects is the redirect-hop budget for one request attempt.
const DefaultMaxRedirects = 10

var credentialHeaders = map[string]bool{
	"Authorization":       true,
	"X-Api-Key":           true,
	"Cookie":              true,
	"Cookie2":             true,
	"Proxy-Authorization": true,
	"X-Synapseone-Tenant": true,
	"X-Synapsedx-Tenant":  true,
}

// ResponseTooLargeError means a response body exceeded the configured limit.
// It is returned instead of silently truncating the body.
type ResponseTooLargeError struct {
	Path  string
	Limit int64
	Kind  string
}

func (e *ResponseTooLargeError) Error() string {
	return fmt.Sprintf("synapseone response %s exceeds the %d-byte %s limit", e.Path, e.Limit, e.Kind)
}

// APIError is returned for non-2xx responses and for a 2xx HTML body (a base
// URL pointing at the console/marketing host instead of the gateway).
type APIError struct {
	StatusCode int
	Path       string
	Body       string
	Code       string
}

func (e *APIError) Error() string {
	code := ""
	if e.Code != "" {
		code = " " + e.Code
	}
	return fmt.Sprintf("synapseone %d%s %s: %s", e.StatusCode, code, e.Path, truncate(e.Body, 500))
}

// Client talks to the SynapseOne gateway (defaults to DefaultBaseURL).
type Client struct {
	BaseURL string
	Token   string // Bearer JWT (user or service-account token)
	APIKey  string // X-API-Key
	Tenant  string // x-synapseone-tenant (platform callers of faststore/queue)
	// BaseDatabase scopes SynapseBase calls to /v1/base/databases/{name}.
	// Empty keeps the legacy flat API (tenant default database).
	BaseDatabase string
	HTTP         *http.Client
	// Timeout bounds one request attempt, including redirects and body reads.
	// A per-call timeout override takes precedence. Zero disables the SDK
	// deadline (the underlying http.Client.Timeout may still apply).
	Timeout time.Duration
	// MaxAttempts is the total number of tries for idempotent requests on
	// 429/502/503/504 (default 3; 1 disables retries).
	MaxAttempts int
	// RetryBase is the exponential backoff base (default 200ms).
	RetryBase time.Duration
	// MaxJSONBytes caps decoded JSON/text bodies (default 8 MiB; 0 disables).
	MaxJSONBytes int64
	// MaxBinaryBytes caps raw binary bodies (default 128 MiB; 0 disables).
	MaxBinaryBytes int64
	// MaxRedirects is the redirect-hop budget (default 10; 0 disables).
	MaxRedirects int
	// TrustedRedirectOrigins permits following cross-origin redirects to these
	// origins. They are always followed WITHOUT credentials.
	TrustedRedirectOrigins []string
}

// New creates a client with a 15s timeout. If baseURL is empty, it resolves
// from SYNAPSEONE_BASE_URL, SYNAPSEDX_BASE_URL, or defaults to DefaultBaseURL.
func New(baseURL string) *Client {
	return NewWithClient(baseURL, nil)
}

// NewDefault creates a client pointing to DefaultBaseURL with a 15s timeout.
func NewDefault() *Client {
	return New("")
}

// NewWithClient allows custom timeout / transport (tests, mTLS, tracing...).
func NewWithClient(baseURL string, httpClient *http.Client) *Client {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: DefaultTimeout}
	}
	if baseURL == "" {
		baseURL = os.Getenv("SYNAPSEONE_BASE_URL")
		if baseURL == "" {
			baseURL = os.Getenv("SYNAPSEDX_BASE_URL")
			if baseURL == "" {
				baseURL = DefaultBaseURL
			}
		}
	}
	timeout := DefaultTimeout
	if httpClient.Timeout > 0 {
		timeout = httpClient.Timeout
	}
	trusted := []string{}
	for _, raw := range strings.Split(os.Getenv("SYNAPSEONE_TRUSTED_REDIRECT_ORIGINS"), ",") {
		if origin, ok := normalizeOrigin(raw); ok {
			trusted = append(trusted, origin)
		}
	}
	return &Client{
		BaseURL:                strings.TrimRight(baseURL, "/"),
		HTTP:                   httpClient,
		Timeout:                timeout,
		MaxAttempts:            3,
		RetryBase:              200 * time.Millisecond,
		MaxJSONBytes:           DefaultMaxJSONBytes,
		MaxBinaryBytes:         DefaultMaxBinaryBytes,
		MaxRedirects:           DefaultMaxRedirects,
		TrustedRedirectOrigins: trusted,
	}
}

// SetToken sets the Bearer JWT for subsequent calls.
func (c *Client) SetToken(t string) { c.Token = t }

// SetAPIKey sets the X-API-Key for subsequent calls.
func (c *Client) SetAPIKey(k string) { c.APIKey = k }

// SetTenant sets the x-synapseone-tenant header used by platform callers of
// Synapse Faststore and SynapseQueue. An empty string clears it.
func (c *Client) SetTenant(t string) { c.Tenant = t }

// WithBaseDatabase returns a shallow copy whose SynapseBase calls address the
// named database instead of the legacy tenant default.
func (c *Client) WithBaseDatabase(name string) *Client {
	clone := *c
	clone.BaseDatabase = name
	return &clone
}

// SetBaseDatabase scopes subsequent SynapseBase calls to a database namespace.
// An empty string restores the legacy flat API (tenant default database).
func (c *Client) SetBaseDatabase(name string) { c.BaseDatabase = name }

func (c *Client) do(method, path string, body any) ([]byte, error) {
	return c.doWithTimeout(method, path, body, 0)
}

// doWithTimeout sends a request with an optional per-call timeout override.
func (c *Client) doWithTimeout(method, path string, body any, timeout time.Duration) ([]byte, error) {
	return c.doWithHeaders(method, path, body, "", nil, timeout)
}

func (c *Client) doWithHeaders(method, path string, body any, contentTypeOverride string, extra http.Header, timeout time.Duration) ([]byte, error) {
	var payload []byte
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, fmt.Errorf("synapseone encode %s: %w", path, err)
		}
		payload = b
	}
	method = strings.ToUpper(method)
	retryable := method == "GET" || method == "HEAD" || method == "OPTIONS" || method == "PUT" || method == "DELETE"
	attempts := c.MaxAttempts
	if attempts < 1 {
		attempts = 1
	}
	base := c.RetryBase
	if base <= 0 {
		base = 200 * time.Millisecond
	}
	var last error
	for attempt := 1; attempt <= attempts; attempt++ {
		var resp *http.Response
		var b []byte
		var err error
		contentType := ""
		if payload != nil {
			contentType = contentTypeOverride
			if contentType == "" {
				contentType = "application/json"
			}
		}
		resp, b, err = c.execute(method, path, payload, contentType, extra, timeout, c.MaxJSONBytes, "JSON")
		if err != nil {
			var tooLarge *ResponseTooLargeError
			if errors.As(err, &tooLarge) {
				return nil, err
			}
			last = err
			if retryable && attempt < attempts && isRetryableNetworkError(err) {
				time.Sleep(backoff(base, attempt))
				continue
			}
			return nil, last
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			apiErr := &APIError{StatusCode: resp.StatusCode, Path: path, Body: string(b)}
			var parsed map[string]any
			if json.Unmarshal(b, &parsed) == nil {
				if s, ok := parsed["error"].(string); ok {
					apiErr.Code = s
				}
			}
			if retryable && isRetryableStatus(resp.StatusCode) && attempt < attempts {
				time.Sleep(retryAfter(resp.Header.Get("Retry-After"), base, attempt))
				last = apiErr
				continue
			}
			return nil, apiErr
		}
		head := strings.ToLower(strings.TrimSpace(string(b)))
		if strings.HasPrefix(head, "<!doctype html") || strings.HasPrefix(head, "<html") {
			// A 200 SPA/HTML response means the base URL is the console host.
			return nil, &APIError{
				StatusCode: resp.StatusCode,
				Path:       path,
				Body:       fmt.Sprintf("expected JSON from %s but received HTML; use %s", c.BaseURL, DefaultBaseURL),
				Code:       "non_json_response",
			}
		}
		return b, nil
	}
	if last == nil {
		last = fmt.Errorf("synapseone %s: retries exhausted", path)
	}
	return nil, last
}

func isRetryableNetworkError(err error) bool {
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		return false
	}
	var tooLarge *ResponseTooLargeError
	return !errors.As(err, &tooLarge)
}

func isRetryableStatus(status int) bool {
	return status == 429 || status == 502 || status == 503 || status == 504
}

func backoff(base time.Duration, attempt int) time.Duration {
	d := base * time.Duration(1<<uint(attempt-1))
	return d + time.Duration(rand.Int63n(int64(base)+1))
}

func retryAfter(value string, base time.Duration, attempt int) time.Duration {
	if value != "" {
		if secs, err := strconv.ParseFloat(value, 64); err == nil && secs >= 0 {
			d := time.Duration(secs * float64(time.Second))
			if d > 30*time.Second {
				d = 30 * time.Second
			}
			return d
		}
	}
	return backoff(base, attempt)
}

// GetBytes fetches a raw binary body (object downloads, attachments).
func (c *Client) GetBytes(path string) ([]byte, error) {
	b, _, err := c.doRaw("GET", path, nil, "", 0)
	return b, err
}

// doRaw sends a raw binary body (no JSON encoding) and returns the response
// bytes plus headers. Used by object storage uploads/downloads.
func (c *Client) doRaw(method, path string, body []byte, contentType string, timeout time.Duration) ([]byte, http.Header, error) {
	resp, b, err := c.execute(strings.ToUpper(method), path, body, contentType, nil, timeout, c.MaxBinaryBytes, "binary")
	if err != nil {
		var tooLarge *ResponseTooLargeError
		if errors.As(err, &tooLarge) {
			return nil, nil, err
		}
		return nil, nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, resp.Header, &APIError{StatusCode: resp.StatusCode, Path: path, Body: string(b)}
	}
	return b, resp.Header, nil
}

// execute performs one request attempt, including safe redirect handling and
// bounded body reads. The auth headers are generated per hop: only the base
// origin receives credentials, and cross-origin requests are refused unless
// their origin is explicitly trusted.
func (c *Client) execute(
	method, path string,
	body []byte,
	contentType string,
	extra http.Header,
	timeout time.Duration,
	limit int64,
	kind string,
) (*http.Response, []byte, error) {
	effective := c.effectiveTimeout(timeout)
	var ctx context.Context
	var cancel context.CancelFunc
	if effective > 0 {
		ctx, cancel = context.WithTimeout(context.Background(), effective)
		defer cancel()
	} else {
		ctx = context.Background()
	}

	method = strings.ToUpper(method)
	nextURL := c.BaseURL + path
	if strings.HasPrefix(path, "http://") || strings.HasPrefix(path, "https://") {
		nextURL = path
	}
	baseOrigin, _ := normalizeOrigin(c.BaseURL)

	for redirects := 0; ; redirects++ {
		req, err := http.NewRequestWithContext(ctx, method, nextURL, bytes.NewReader(body))
		if err != nil {
			return nil, nil, fmt.Errorf("synapseone request %s: %w", path, err)
		}
		if contentType != "" {
			req.Header.Set("Content-Type", contentType)
		}
		for key, values := range extra {
			for _, value := range values {
				req.Header.Add(key, value)
			}
		}
		origin, _ := normalizeOrigin(nextURL)
		credentialsAllowed := origin == baseOrigin
		if credentialsAllowed {
			if c.Token != "" {
				req.Header.Set("Authorization", "Bearer "+c.Token)
			}
			if c.APIKey != "" {
				req.Header.Set("X-API-Key", c.APIKey)
			}
			if c.Tenant != "" {
				req.Header.Set("x-synapseone-tenant", c.Tenant)
			}
		} else {
			stripCredentialHeaders(req.Header)
		}

		// Never let Go's default redirect policy replay credentials or bypass
		// the origin allowlist; redirects are handled below.
		tmp := *c.HTTP
		tmp.CheckRedirect = func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}
		resp, err := tmp.Do(req)
		if err != nil {
			return nil, nil, fmt.Errorf("synapseone network %s: %w", path, err)
		}

		if !isRedirectStatus(resp.StatusCode) {
			b, readErr := readLimited(resp.Body, limit, path, kind)
			resp.Body.Close()
			if readErr != nil {
				return resp, nil, readErr
			}
			return resp, b, nil
		}

		location := resp.Header.Get("Location")
		if location == "" {
			b, readErr := readLimited(resp.Body, limit, path, kind)
			resp.Body.Close()
			if readErr != nil {
				return resp, nil, readErr
			}
			return resp, b, nil
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()

		if redirects >= c.MaxRedirects {
			return nil, nil, &APIError{
				StatusCode: resp.StatusCode,
				Path:       path,
				Code:       "too_many_redirects",
				Body:       fmt.Sprintf("too many redirects (%d)", c.MaxRedirects),
			}
		}

		next, err := url.Parse(location)
		if err != nil {
			return nil, nil, &APIError{StatusCode: resp.StatusCode, Path: path, Code: "redirect_not_allowed", Body: err.Error()}
		}
		current, _ := url.Parse(nextURL)
		next = current.ResolveReference(next)
		if next.Scheme != "http" && next.Scheme != "https" {
			return nil, nil, &APIError{
				StatusCode: resp.StatusCode,
				Path:       path,
				Code:       "redirect_not_allowed",
				Body:       fmt.Sprintf("refusing non-HTTP redirect to %s", next.String()),
			}
		}
		nextOrigin, ok := normalizeOrigin(next.String())
		if !ok {
			return nil, nil, &APIError{StatusCode: resp.StatusCode, Path: path, Code: "redirect_not_allowed", Body: "invalid redirect URL"}
		}
		if nextOrigin != origin && !c.trustedOrigin(nextOrigin) {
			return nil, nil, &APIError{
				StatusCode: resp.StatusCode,
				Path:       path,
				Code:       "redirect_not_allowed",
				Body: fmt.Sprintf(
					"refusing cross-origin redirect from %s to %s; add the target origin to TrustedRedirectOrigins to follow it without credentials",
					origin, nextOrigin,
				),
			}
		}
		if resp.StatusCode == 303 || ((resp.StatusCode == 301 || resp.StatusCode == 302) && method == "POST") {
			method = "GET"
			body = nil
			contentType = ""
		}
		nextURL = next.String()
	}
}

func (c *Client) effectiveTimeout(override time.Duration) time.Duration {
	if override > 0 {
		return override
	}
	var effective time.Duration
	if c.Timeout > 0 {
		effective = c.Timeout
	}
	if c.HTTP != nil && c.HTTP.Timeout > 0 && (effective == 0 || c.HTTP.Timeout < effective) {
		effective = c.HTTP.Timeout
	}
	return effective
}

func (c *Client) trustedOrigin(origin string) bool {
	for _, configured := range c.TrustedRedirectOrigins {
		if normalized, ok := normalizeOrigin(configured); ok && normalized == origin {
			return true
		}
	}
	return false
}

func normalizeOrigin(raw string) (string, bool) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" {
		return "", false
	}
	port := parsed.Port()
	if port == "" {
		if parsed.Scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	return fmt.Sprintf("%s://%s:%s", parsed.Scheme, strings.ToLower(parsed.Hostname()), port), true
}

func stripCredentialHeaders(headers http.Header) {
	for key := range headers {
		if credentialHeaders[http.CanonicalHeaderKey(key)] {
			headers.Del(key)
		}
	}
}

func isRedirectStatus(status int) bool {
	switch status {
	case 301, 302, 303, 307, 308:
		return true
	default:
		return false
	}
}

func readLimited(r io.Reader, limit int64, path, kind string) ([]byte, error) {
	if limit <= 0 {
		b, err := io.ReadAll(r)
		if err != nil {
			return nil, fmt.Errorf("synapseone read %s: %w", path, err)
		}
		return b, nil
	}
	b, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, fmt.Errorf("synapseone read %s: %w", path, err)
	}
	if int64(len(b)) > limit {
		return nil, &ResponseTooLargeError{Path: path, Limit: limit, Kind: kind}
	}
	return b, nil
}

// Health returns the shallow gateway health payload.
func (c *Client) Health() (map[string]any, error) {
	b, err := c.doWithTimeout("GET", "/health", nil, DefaultTimeout)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// Ready returns the aggregate readiness payload. A 503 ("degraded") is
// returned as data, not an error, so Tier-2 can project the upstream list.
// Use ReadyStrict for probe semantics that fail on degraded.
func (c *Client) Ready() (map[string]any, error) {
	return c.ready(false)
}

// ReadyStrict is Ready with throw-on-degraded semantics.
func (c *Client) ReadyStrict() (map[string]any, error) {
	return c.ready(true)
}

func (c *Client) ready(strict bool) (map[string]any, error) {
	b, err := c.doWithTimeout("GET", "/ready", nil, DefaultTimeout)
	if err != nil {
		var apiErr *APIError
		if errors.As(err, &apiErr) && apiErr.StatusCode == 503 && !strict {
			var out map[string]any
			if json.Unmarshal([]byte(apiErr.Body), &out) == nil {
				return out, nil
			}
		}
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func unmarshal(b []byte, out any) error {
	if len(b) == 0 {
		return nil
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(b, out); err != nil {
		return fmt.Errorf("synapseone decode: %w", err)
	}
	return nil
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}

func pathEscape(s string) string { return url.PathEscape(s) }

// queryString encodes non-empty management-list parameters.
func queryString(params map[string]string) string {
	if len(params) == 0 {
		return ""
	}
	values := url.Values{}
	for key, value := range params {
		if value != "" {
			values.Set(key, value)
		}
	}
	if len(values) == 0 {
		return ""
	}
	return "?" + values.Encode()
}

// ---------- auth ----------

// Login issues tokens via dev login (IAM_ALLOW_DEV_LOGIN=true) or test seed.
func (c *Client) Login(email, orgSlug string) (map[string]any, error) {
	if orgSlug == "" {
		orgSlug = "acme"
	}
	b, err := c.do("POST", "/v1/auth/login", map[string]any{"email": email, "orgSlug": orgSlug})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// Register creates a first-party account (email + password).
func (c *Client) Register(email, password, orgSlug, displayName string) (map[string]any, error) {
	if orgSlug == "" {
		orgSlug = "acme"
	}
	body := map[string]any{"email": email, "password": password, "orgSlug": orgSlug}
	if displayName != "" {
		body["displayName"] = displayName
	}
	b, err := c.do("POST", "/v1/auth/register", body)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// LoginWithPassword signs in with a first-party email+password credential.
func (c *Client) LoginWithPassword(email, password, orgSlug string) (map[string]any, error) {
	if orgSlug == "" {
		orgSlug = "acme"
	}
	b, err := c.do("POST", "/v1/auth/login", map[string]any{
		"email": email, "password": password, "orgSlug": orgSlug,
	})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ChangePassword rotates the current user's password and revokes other sessions.
func (c *Client) ChangePassword(currentPassword, newPassword string) (map[string]any, error) {
	b, err := c.do("POST", "/v1/auth/password/change", map[string]any{
		"currentPassword": currentPassword, "newPassword": newPassword,
	})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// RequestPasswordReset asks for a single-use reset token (always 202).
func (c *Client) RequestPasswordReset(email, orgSlug string) (map[string]any, error) {
	if orgSlug == "" {
		orgSlug = "acme"
	}
	b, err := c.do("POST", "/v1/auth/password/forgot", map[string]any{"email": email, "orgSlug": orgSlug})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ResetPassword consumes a single-use reset token.
func (c *Client) ResetPassword(token, newPassword string) (map[string]any, error) {
	b, err := c.do("POST", "/v1/auth/password/reset", map[string]any{"token": token, "newPassword": newPassword})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// VerifyEmail consumes an email verification token.
func (c *Client) VerifyEmail(token string) (map[string]any, error) {
	b, err := c.do("POST", "/v1/auth/email/verify", map[string]any{"token": token})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// RequestEmailVerification re-issues a verification token for the current user.
func (c *Client) RequestEmailVerification() (map[string]any, error) {
	b, err := c.do("POST", "/v1/auth/email/verify/request", map[string]any{})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ListSessions lists the current user's refresh-token sessions.
func (c *Client) ListSessions() ([]any, error) {
	b, err := c.do("GET", "/v1/auth/sessions", nil)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// RevokeSession revokes one refresh-token session by id.
func (c *Client) RevokeSession(id string) error {
	_, err := c.do("DELETE", "/v1/auth/sessions/"+pathEscape(id), nil)
	return err
}

// ExchangeTokenInput describes a delegated token exchange (Tier 2 -> Tier 1).
type ExchangeTokenInput struct {
	UserID     string   `json:"userId"`
	AccountID  string   `json:"accountId,omitempty"`
	OrgID      string   `json:"orgId,omitempty"`
	Scopes     []string `json:"scopes,omitempty"`
	Audience   string   `json:"audience,omitempty"`
	TTLSeconds int      `json:"ttlSeconds,omitempty"`
}

// ExchangeToken obtains a short-lived, user-bound delegated token. The client
// must present a service-account Bearer token or an API key.
func (c *Client) ExchangeToken(in ExchangeTokenInput) (map[string]any, error) {
	b, err := c.do("POST", "/v1/auth/exchange", in)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// Refresh rotates a refresh token (atomic server-side; old token is revoked).
func (c *Client) Refresh(refreshToken string) (map[string]any, error) {
	b, err := c.do("POST", "/v1/auth/refresh", map[string]any{"refreshToken": refreshToken})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// Logout revokes a single refresh token.
func (c *Client) Logout(refreshToken string) error {
	_, err := c.do("POST", "/v1/auth/logout", map[string]any{"refreshToken": refreshToken})
	return err
}

// LogoutAll revokes every session of the token owner (takes any still-valid refresh token).
func (c *Client) LogoutAll(refreshToken string) (map[string]any, error) {
	b, err := c.do("POST", "/v1/auth/logout-all", map[string]any{"refreshToken": refreshToken})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// Verify checks the current Bearer / X-API-Key without fetching the user.
func (c *Client) Verify() (map[string]any, error) {
	b, err := c.do("GET", "/v1/auth/verify", nil)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// Me returns the user record behind the current Bearer token.
func (c *Client) Me() (map[string]any, error) {
	b, err := c.do("GET", "/v1/auth/me", nil)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// OIDCConfig returns the IdP discovery info (issuer, client, demo-callback flag).
func (c *Client) OIDCConfig() (map[string]any, error) {
	b, err := c.do("GET", "/v1/auth/oidc/config", nil)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// OIDCStart begins the SSO round-trip (returns authorizeUrl + signed state).
func (c *Client) OIDCStart(org string) (map[string]any, error) {
	if org == "" {
		org = "acme"
	}
	b, err := c.do("GET", "/v1/auth/oidc/start?org="+url.QueryEscape(org), nil)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// OIDCCallback exchanges an IdP authorization code (+ signed state) for tokens.
func (c *Client) OIDCCallback(code, state string) (map[string]any, error) {
	b, err := c.do("POST", "/v1/auth/oidc/callback", map[string]any{"code": code, "state": state})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ---------- orgs / accounts / users ----------

func (c *Client) ListOrgs() ([]any, error) {
	b, err := c.do("GET", "/v1/orgs", nil)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// CreateOrg creates an organization by slug.
func (c *Client) CreateOrg(slug, displayName string) (map[string]any, error) {
	if displayName == "" {
		displayName = slug
	}
	b, err := c.do("POST", "/v1/orgs", map[string]any{"slug": slug, "displayName": displayName})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ListAccounts lists accounts in an org.
func (c *Client) ListAccounts(orgID string) ([]any, error) {
	b, err := c.do("GET", "/v1/orgs/"+pathEscape(orgID)+"/accounts", nil)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// UpdateOrg renames an organization (display metadata only).
func (c *Client) UpdateOrg(orgID, displayName string) (map[string]any, error) {
	b, err := c.do("PATCH", "/v1/orgs/"+pathEscape(orgID), map[string]any{"displayName": displayName})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// GetAccount reads one account and its credential counts.
func (c *Client) GetAccount(accountID string) (map[string]any, error) {
	b, err := c.do("GET", "/v1/accounts/"+pathEscape(accountID), nil)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// UpdateAccount renames an account (display metadata only).
func (c *Client) UpdateAccount(accountID, displayName string) (map[string]any, error) {
	b, err := c.do("PATCH", "/v1/accounts/"+pathEscape(accountID), map[string]any{"displayName": displayName})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// UpdateUser updates a user's display name.
func (c *Client) UpdateUser(userID, displayName string) (map[string]any, error) {
	b, err := c.do("PATCH", "/v1/users/"+pathEscape(userID), map[string]any{"displayName": displayName})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// CreateAccount creates an account under an org.
func (c *Client) CreateAccount(orgID, slug, displayName string) (map[string]any, error) {
	if displayName == "" {
		displayName = slug
	}
	b, err := c.do("POST", "/v1/orgs/"+pathEscape(orgID)+"/accounts", map[string]any{"slug": slug, "displayName": displayName})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ListUsers lists users in an org.
func (c *Client) ListUsers(orgID string) ([]any, error) {
	b, err := c.do("GET", "/v1/orgs/"+pathEscape(orgID)+"/users", nil)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// CreateUser upserts a user in an org.
func (c *Client) CreateUser(orgID, email, displayName string) (map[string]any, error) {
	b, err := c.do("POST", "/v1/orgs/"+pathEscape(orgID)+"/users", map[string]any{"email": email, "displayName": displayName})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// UserPolicies lists the effective policy documents of a user (debug helper).
func (c *Client) UserPolicies(userID string) ([]any, error) {
	b, err := c.do("GET", "/v1/users/"+pathEscape(userID)+"/policies", nil)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ---------- roles / policies / authorize ----------

func (c *Client) CreateRole(accountID, slug, description string) (map[string]any, error) {
	b, err := c.do("POST", "/v1/accounts/"+pathEscape(accountID)+"/roles", map[string]any{"slug": slug, "description": description})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (c *Client) ListRoles(accountID string) ([]any, error) {
	b, err := c.do("GET", "/v1/accounts/"+pathEscape(accountID)+"/roles", nil)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// UpdateRole updates a role description.
func (c *Client) UpdateRole(roleID, description string) (map[string]any, error) {
	b, err := c.do("PATCH", "/v1/roles/"+pathEscape(roleID), map[string]any{"description": description})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// UpdatePolicy updates a policy description and/or document.
func (c *Client) UpdatePolicy(policyID string, patch map[string]any) (map[string]any, error) {
	b, err := c.do("PATCH", "/v1/policies/"+pathEscape(policyID), patch)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (c *Client) DeleteRole(roleID string) error {
	_, err := c.do("DELETE", "/v1/roles/"+pathEscape(roleID), nil)
	return err
}

func (c *Client) CreatePolicy(accountID, slug string, document any, description string) (map[string]any, error) {
	b, err := c.do("POST", "/v1/accounts/"+pathEscape(accountID)+"/policies", map[string]any{"slug": slug, "document": document, "description": description})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (c *Client) ListPolicies(accountID string) ([]any, error) {
	b, err := c.do("GET", "/v1/accounts/"+pathEscape(accountID)+"/policies", nil)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (c *Client) DeletePolicy(policyID string) error {
	_, err := c.do("DELETE", "/v1/policies/"+pathEscape(policyID), nil)
	return err
}

// AttachPolicy attaches a policy to a role.
func (c *Client) AttachPolicy(roleID, policyID string) error {
	_, err := c.do("POST", "/v1/roles/"+pathEscape(roleID)+"/attach", map[string]any{"policyId": policyID})
	return err
}

// DetachPolicy removes a policy from a role.
func (c *Client) DetachPolicy(roleID, policyID string) error {
	_, err := c.do("DELETE", "/v1/roles/"+pathEscape(roleID)+"/policies/"+pathEscape(policyID), nil)
	return err
}

// RolePolicies lists the policies attached to a role.
func (c *Client) RolePolicies(roleID string) ([]any, error) {
	b, err := c.do("GET", "/v1/roles/"+pathEscape(roleID)+"/policies", nil)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// AssignRole assigns a role to a user.
func (c *Client) AssignRole(userID, roleID string) error {
	_, err := c.do("POST", "/v1/users/"+pathEscape(userID)+"/assign", map[string]any{"roleId": roleID})
	return err
}

// UnassignRole removes a role from a user.
func (c *Client) UnassignRole(userID, roleID string) error {
	_, err := c.do("DELETE", "/v1/users/"+pathEscape(userID)+"/roles/"+pathEscape(roleID), nil)
	return err
}

// UserRoles lists the roles assigned to a user.
func (c *Client) UserRoles(userID string) ([]any, error) {
	b, err := c.do("GET", "/v1/users/"+pathEscape(userID)+"/roles", nil)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// Authorize checks userId/action/resource with optional context.
func (c *Client) Authorize(userID, action, resource string, context map[string]any) (map[string]any, error) {
	b, err := c.do("POST", "/v1/authorize", map[string]any{"userId": userID, "action": action, "resource": resource, "context": context})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// Simulate dry-runs policy documents without a user (like AWS IAM Policy Simulator).
func (c *Client) Simulate(documents []any, action, resource string, context map[string]any) (map[string]any, error) {
	b, err := c.do("POST", "/v1/authorize/dry-run", map[string]any{"documents": documents, "action": action, "resource": resource, "context": context})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ListAudit reads the audit log (limit clamped server-side to 1..200).
func (c *Client) ListAudit(limit int, actor string) ([]any, error) {
	return c.ListAuditFiltered(AuditFilter{Limit: limit, Actor: actor})
}

// AuditFilter narrows the tenant-scoped audit query (#32).
type AuditFilter struct {
	Limit    int
	Offset   int
	Actor    string
	Action   string
	Resource string
	From     string
	To       string
	Allowed  *bool
}

// ListAuditFiltered reads the audit trail with action/resource/time filters.
func (c *Client) ListAuditFiltered(f AuditFilter) ([]any, error) {
	limit := f.Limit
	if limit <= 0 {
		limit = 50
	}
	v := url.Values{}
	v.Set("limit", strconv.Itoa(limit))
	if f.Offset > 0 {
		v.Set("offset", strconv.Itoa(f.Offset))
	}
	for k, val := range map[string]string{
		"actor": f.Actor, "action": f.Action, "resource": f.Resource, "from": f.From, "to": f.To,
	} {
		if val != "" {
			v.Set(k, val)
		}
	}
	if f.Allowed != nil {
		v.Set("allowed", strconv.FormatBool(*f.Allowed))
	}
	b, err := c.do("GET", "/v1/audit?"+v.Encode(), nil)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ---------- API keys ----------

func (c *Client) CreateAPIKey(accountID, name string, scopes []string) (map[string]any, error) {
	if name == "" {
		name = "default"
	}
	if len(scopes) == 0 {
		// Least privilege: callers must ask for "*" explicitly.
		scopes = []string{"*:read"}
	}
	b, err := c.do("POST", "/v1/accounts/"+pathEscape(accountID)+"/keys", map[string]any{"name": name, "scopes": scopes})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// GetAPIKey reads API-key metadata by id (never the secret).
func (c *Client) GetAPIKey(keyID string) (map[string]any, error) {
	b, err := c.do("GET", "/v1/keys/"+pathEscape(keyID), nil)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (c *Client) RevokeAPIKey(keyID string) error {
	_, err := c.do("DELETE", "/v1/keys/"+pathEscape(keyID), nil)
	return err
}

// ListAPIKeys returns key metadata for an account (id/prefix only — never secrets).
func (c *Client) ListAPIKeys(accountID string) ([]any, error) {
	b, err := c.do("GET", "/v1/accounts/"+pathEscape(accountID)+"/keys", nil)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// VerifyAPIKey checks a raw key via the internal verify endpoint.
func (c *Client) VerifyAPIKey(apiKey string) (map[string]any, error) {
	b, err := c.do("POST", "/v1/keys/verify", map[string]any{"apiKey": apiKey})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ---------- service accounts ----------

func (c *Client) CreateServiceAccount(accountID, slug, description string) (map[string]any, error) {
	b, err := c.do("POST", "/v1/accounts/"+pathEscape(accountID)+"/service-accounts", map[string]any{"slug": slug, "description": description})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// GetServiceAccount reads one service account and its roles.
func (c *Client) GetServiceAccount(saID string) (map[string]any, error) {
	b, err := c.do("GET", "/v1/service-accounts/"+pathEscape(saID), nil)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (c *Client) ListServiceAccounts(accountID string) ([]any, error) {
	b, err := c.do("GET", "/v1/accounts/"+pathEscape(accountID)+"/service-accounts", nil)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ServiceAccountToken mints a short-lived JWT for a service account.
// A nil scopes slice delegates the caller's own scopes (never widens to '*');
// pass an explicit list to narrow the minted token.
func (c *Client) ServiceAccountToken(saID string, scopes []string) (map[string]any, error) {
	body := map[string]any{}
	if scopes != nil {
		body["scopes"] = scopes
	}
	b, err := c.do("POST", "/v1/service-accounts/"+pathEscape(saID)+"/token", body)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// Call is a generic escape hatch (forward-compat with endpoints added after
// this SDK). Method is e.g. "GET"/"POST"/"PUT"/"DELETE"; path must start
// with "/". Decodes the JSON response into `any` (use a typed assertion or
// UnwrapExecutions on the result as needed).
func (c *Client) Call(method, path string, body any) (any, error) {
	m := strings.ToUpper(strings.TrimSpace(method))
	if m == "" {
		m = "GET"
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	if m == "GET" || m == "HEAD" {
		body = nil
	}
	b, err := c.do(m, path, body)
	if err != nil {
		return nil, err
	}
	if len(b) == 0 {
		return nil, nil
	}
	var out any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ---------- workflow credentials (account-scoped secrets) ----------
//
// Secrets are encrypted at rest and NEVER returned. Metadata is
// {id, accountId, name, kind, createdAt, updatedAt}; expiry/version are not part
// of this contract.

// CreateCredential is the legacy account-route alias. expiresAt is retained for
// source compatibility and ignored; use CreateWorkflowCredential for new code.
func (c *Client) CreateCredential(accountID, name, credType, secret, expiresAt string) (map[string]any, error) {
	_ = expiresAt
	body := map[string]any{"name": name, "type": credType, "secret": secret}
	b, err := c.do("POST", "/v1/accounts/"+pathEscape(accountID)+"/credentials", body)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ListCredentials is the legacy account-route alias for workflow credentials.
func (c *Client) ListCredentials(accountID string) ([]any, error) {
	b, err := c.do("GET", "/v1/accounts/"+pathEscape(accountID)+"/credentials", nil)
	if err != nil {
		return nil, err
	}
	var env struct {
		Data []any `json:"data"`
	}
	if err := unmarshal(b, &env); err == nil && env.Data != nil {
		return env.Data, nil
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// CreateWorkflowCredential stores an account credential directly via POST /v1/credentials.
func (c *Client) CreateWorkflowCredential(accountID, name, kind, secret string) (map[string]any, error) {
	body := map[string]any{"accountId": accountID, "name": name, "kind": kind, "secret": secret}
	b, err := c.do("POST", "/v1/credentials", body)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ListWorkflowCredentials lists credential metadata via GET /v1/credentials(?accountId=...).
func (c *Client) ListWorkflowCredentials(accountID string) ([]any, error) {
	path := "/v1/credentials"
	if accountID != "" {
		path += "?accountId=" + url.QueryEscape(accountID)
	}
	b, err := c.do("GET", path, nil)
	if err != nil {
		return nil, err
	}
	var env struct {
		Data []any `json:"data"`
	}
	if err := unmarshal(b, &env); err == nil && env.Data != nil {
		return env.Data, nil
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// GetCredential fetches one credential's metadata (never the secret).
func (c *Client) GetCredential(id string) (map[string]any, error) {
	b, err := c.do("GET", "/v1/credentials/"+pathEscape(id), nil)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// DeleteCredential deletes a credential.
func (c *Client) DeleteCredential(id string) error {
	_, err := c.do("DELETE", "/v1/credentials/"+pathEscape(id), nil)
	return err
}

// RotateCredential rotates a workflow credential's secret; the old secret stops working.
func (c *Client) RotateCredential(id, secret string) (map[string]any, error) {
	b, err := c.do("POST", "/v1/credentials/"+pathEscape(id)+"/rotate", map[string]any{"secret": secret})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ---------- LDS (datasources / licenses / attributes / records / entities) ----------
//
// Contract: GET /v1/lds/licenses returns the built-in SPDX + proprietary
// catalog; datasources own a name/entityType/license plus a set of typed
// attributes; records are ingested into NGSI-LD entities exported as JSON-LD.
// Every endpoint accepts a Bearer JWT or an X-API-Key.

// ListLDSLicenses lists the built-in license catalog ({id, name, url, openData}).
func (c *Client) ListLDSLicenses() ([]any, error) {
	b, err := c.do("GET", "/v1/lds/licenses", nil)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ListLDSDatasources lists datasources, optionally filtered by orgID/accountID
// (pass "" to omit a filter).
func (c *Client) ListLDSDatasources(orgID, accountID string) ([]any, error) {
	q := url.Values{}
	if orgID != "" {
		q.Set("orgId", orgID)
	}
	if accountID != "" {
		q.Set("accountId", accountID)
	}
	p := "/v1/lds/datasources"
	if qs := q.Encode(); qs != "" {
		p += "?" + qs
	}
	b, err := c.do("GET", p, nil)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// CreateLDSDatasource creates a datasource from the contract body: name,
// entityType and license are required; slug/licenseUrl/contexts/
// defaultVisibility/description/orgId/accountId are optional.
func (c *Client) CreateLDSDatasource(body map[string]any) (map[string]any, error) {
	b, err := c.do("POST", "/v1/lds/datasources", body)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// GetLDSDatasource fetches one datasource plus its attributes and stats.
func (c *Client) GetLDSDatasource(id string) (map[string]any, error) {
	b, err := c.do("GET", "/v1/lds/datasources/"+pathEscape(id), nil)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// UpdateLDSDatasource patches a datasource (partial body; same fields as create).
func (c *Client) UpdateLDSDatasource(id string, patch map[string]any) (map[string]any, error) {
	b, err := c.do("PATCH", "/v1/lds/datasources/"+pathEscape(id), patch)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// DeleteLDSDatasource removes a datasource ({ok: true} on success).
func (c *Client) DeleteLDSDatasource(id string) error {
	_, err := c.do("DELETE", "/v1/lds/datasources/"+pathEscape(id), nil)
	return err
}

// ListLDSAttributes lists a datasource's attribute definitions.
func (c *Client) ListLDSAttributes(datasourceID string) ([]any, error) {
	b, err := c.do("GET", "/v1/lds/datasources/"+pathEscape(datasourceID)+"/attributes", nil)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// SetLDSAttributes replaces a datasource's attribute definitions
// ([{name, ngsiLdType?, visibility?, description?, sourceField?}]). The server
// rejects reserved names with 400 reserved_attribute.
func (c *Client) SetLDSAttributes(datasourceID string, attributes []any) ([]any, error) {
	b, err := c.do("PUT", "/v1/lds/datasources/"+pathEscape(datasourceID)+"/attributes",
		map[string]any{"attributes": attributes})
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// IngestLDSRecords ingests records into a datasource. records accepts a single
// record object, a []any of records (wrapped as {"records": ...}), or a
// pre-wrapped map already carrying a "records" or "record" key.
func (c *Client) IngestLDSRecords(datasourceID string, records any) (map[string]any, error) {
	var body any
	switch v := records.(type) {
	case []any:
		body = map[string]any{"records": v}
	case map[string]any:
		if _, ok := v["records"]; ok {
			body = v
		} else if _, ok := v["record"]; ok {
			body = v
		} else {
			body = map[string]any{"record": v}
		}
	default:
		body = map[string]any{"record": records}
	}
	b, err := c.do("POST", "/v1/lds/datasources/"+pathEscape(datasourceID)+"/records", body)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ListLDSEntities lists NGSI-LD entities of a datasource. params is allowlisted
// to limit (1..500, server default 100), offset and visibility=public|restricted.
func (c *Client) ListLDSEntities(datasourceID string, params map[string]string) ([]any, error) {
	allowed := []string{"limit", "offset", "visibility"}
	q := url.Values{}
	for _, k := range allowed {
		if v, ok := params[k]; ok && v != "" {
			q.Set(k, v)
		}
	}
	p := "/v1/lds/datasources/" + pathEscape(datasourceID) + "/entities"
	if qs := q.Encode(); qs != "" {
		p += "?" + qs
	}
	b, err := c.do("GET", p, nil)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// GetLDSEntity fetches one entity by its NGSI-LD id (404 not_found when absent).
func (c *Client) GetLDSEntity(datasourceID, entityID string) (map[string]any, error) {
	b, err := c.do("GET", "/v1/lds/datasources/"+pathEscape(datasourceID)+"/entities/"+pathEscape(entityID), nil)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// GetLDSStats reads a datasource's record/attribute counts and last ingest time.
func (c *Client) GetLDSStats(datasourceID string) (map[string]any, error) {
	b, err := c.do("GET", "/v1/lds/datasources/"+pathEscape(datasourceID)+"/stats", nil)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func ngsiHeaders(tenant string) http.Header {
	h := http.Header{}
	h.Set("Accept", "application/ld+json")
	if tenant != "" {
		h.Set("NGSILD-Tenant", tenant)
	}
	return h
}

// NGSIListEntities queries entities via GET /ngsi-ld/v1/entities.
func (c *Client) NGSIListEntities(tenant string, params map[string]string) ([]any, error) {
	allowed := []string{"type", "id", "idPattern", "attrs", "q", "georel", "geometry", "coordinates", "geoproperty", "options", "format", "count", "limit", "offset", "visibility"}
	q := url.Values{}
	for _, k := range allowed {
		if v := params[k]; v != "" {
			q.Set(k, v)
		}
	}
	p := "/ngsi-ld/v1/entities"
	if qs := q.Encode(); qs != "" {
		p += "?" + qs
	}
	b, err := c.doWithHeaders("GET", p, nil, "", ngsiHeaders(tenant), 0)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// NGSIGetEntity fetches one entity via GET /ngsi-ld/v1/entities/{entityId}.
func (c *Client) NGSIGetEntity(tenant, entityID string, params map[string]string) (map[string]any, error) {
	allowed := []string{"attrs", "options", "format", "visibility"}
	q := url.Values{}
	for _, k := range allowed {
		if v := params[k]; v != "" {
			q.Set(k, v)
		}
	}
	p := "/ngsi-ld/v1/entities/" + pathEscape(entityID)
	if qs := q.Encode(); qs != "" {
		p += "?" + qs
	}
	b, err := c.doWithHeaders("GET", p, nil, "", ngsiHeaders(tenant), 0)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// NGSICreateEntity creates one entity via POST /ngsi-ld/v1/entities.
func (c *Client) NGSICreateEntity(tenant string, entity map[string]any) error {
	_, err := c.doWithHeaders("POST", "/ngsi-ld/v1/entities", entity, "application/ld+json", ngsiHeaders(tenant), 0)
	return err
}

// NGSIUpdateEntityAttrs patches attributes via PATCH /ngsi-ld/v1/entities/{id}/attrs.
func (c *Client) NGSIUpdateEntityAttrs(tenant, entityID string, attrs map[string]any) error {
	_, err := c.doWithHeaders("PATCH", "/ngsi-ld/v1/entities/"+pathEscape(entityID)+"/attrs", attrs, "application/merge-patch+json", ngsiHeaders(tenant), 0)
	return err
}

// NGSIDeleteEntity deletes an entity via DELETE /ngsi-ld/v1/entities/{id}.
func (c *Client) NGSIDeleteEntity(tenant, entityID string) error {
	_, err := c.doWithHeaders("DELETE", "/ngsi-ld/v1/entities/"+pathEscape(entityID), nil, "", ngsiHeaders(tenant), 0)
	return err
}

// NGSIUpsertEntities batch upserts entities via POST /ngsi-ld/v1/entityOperations/upsert.
func (c *Client) NGSIUpsertEntities(tenant string, entities []any, replace bool) (any, error) {
	p := "/ngsi-ld/v1/entityOperations/upsert"
	if replace {
		p += "?options=replace"
	}
	b, err := c.doWithHeaders("POST", p, entities, "application/ld+json", ngsiHeaders(tenant), 0)
	if err != nil {
		return nil, err
	}
	if len(bytes.TrimSpace(b)) == 0 {
		return nil, nil
	}
	var out any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// NGSIQueryEntities queries entities via POST /ngsi-ld/v1/entityOperations/query.
func (c *Client) NGSIQueryEntities(tenant string, queryBody map[string]any) ([]any, error) {
	b, err := c.doWithHeaders("POST", "/ngsi-ld/v1/entityOperations/query", queryBody, "application/ld+json", ngsiHeaders(tenant), 0)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// NGSIListTypes lists available entity types via GET /ngsi-ld/v1/types.
func (c *Client) NGSIListTypes(tenant string, details bool) (any, error) {
	p := "/ngsi-ld/v1/types"
	if details {
		p += "?details=true"
	}
	b, err := c.doWithHeaders("GET", p, nil, "", ngsiHeaders(tenant), 0)
	if err != nil {
		return nil, err
	}
	var out any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// NGSIListAttributes lists available attributes via GET /ngsi-ld/v1/attributes.
func (c *Client) NGSIListAttributes(tenant string, details bool) (any, error) {
	p := "/ngsi-ld/v1/attributes"
	if details {
		p += "?details=true"
	}
	b, err := c.doWithHeaders("GET", p, nil, "", ngsiHeaders(tenant), 0)
	if err != nil {
		return nil, err
	}
	var out any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ---------- workflows / templates / executions ----------

func (c *Client) ListWorkflows() (any, error) {
	b, err := c.do("GET", "/v1/workflows", nil)
	if err != nil {
		return nil, err
	}
	var out any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (c *Client) GetWorkflow(id string) (map[string]any, error) {
	b, err := c.do("GET", "/v1/workflows/"+pathEscape(id), nil)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// CreateWorkflowFromTemplate instantiates a built-in template on the engine.
func (c *Client) CreateWorkflowFromTemplate(template, name string) (map[string]any, error) {
	b, err := c.do("POST", "/v1/workflows", map[string]any{"template": template, "name": name})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// CreateWorkflowRaw creates a workflow from a raw workflow definition.
func (c *Client) CreateWorkflowRaw(name string, definition any) (map[string]any, error) {
	b, err := c.do("POST", "/v1/workflows", map[string]any{"name": name, "definition": definition})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// UpdateWorkflow updates a workflow's name and/or definition.
func (c *Client) UpdateWorkflow(id string, patch map[string]any) (map[string]any, error) {
	b, err := c.do("PUT", "/v1/workflows/"+pathEscape(id), patch)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (c *Client) ActivateWorkflow(id string) error {
	_, err := c.do("POST", "/v1/workflows/"+pathEscape(id)+"/activate", map[string]any{})
	return err
}

// DeleteWorkflow removes a workflow from the engine.
func (c *Client) DeleteWorkflow(id string) error {
	_, err := c.do("DELETE", "/v1/workflows/"+pathEscape(id), nil)
	return err
}

func (c *Client) DeactivateWorkflow(id string) error {
	_, err := c.do("POST", "/v1/workflows/"+pathEscape(id)+"/deactivate", map[string]any{})
	return err
}

// ExecuteWorkflow triggers a manual execution (proxied to the engine).
func (c *Client) ExecuteWorkflow(id string, payload any) (map[string]any, error) {
	if payload == nil {
		payload = map[string]any{}
	}
	b, err := c.do("POST", "/v1/workflows/"+pathEscape(id)+"/execute", payload)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ---------- durable human tasks (#44) ----------

// CreateHumanTask creates a durable human task.
func (c *Client) CreateHumanTask(input map[string]any) (map[string]any, error) {
	b, err := c.do("POST", "/v1/human-tasks", input)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ListHumanTasks lists tenant-scoped human tasks.
func (c *Client) ListHumanTasks(query map[string]string) ([]any, error) {
	values := url.Values{}
	for k, v := range query {
		if v != "" {
			values.Set(k, v)
		}
	}
	path := "/v1/human-tasks"
	if encoded := values.Encode(); encoded != "" {
		path += "?" + encoded
	}
	b, err := c.do("GET", path, nil)
	if err != nil {
		return nil, err
	}
	var out struct {
		Items []any `json:"items"`
	}
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out.Items, nil
}

// GetHumanTask fetches one task.
func (c *Client) GetHumanTask(id string) (map[string]any, error) {
	b, err := c.do("GET", "/v1/human-tasks/"+pathEscape(id), nil)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ClaimHumanTask claims an open task for the caller.
func (c *Client) ClaimHumanTask(id string) (map[string]any, error) {
	b, err := c.do("POST", "/v1/human-tasks/"+pathEscape(id)+"/claim", map[string]any{})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// CompleteHumanTask approves a task and resumes its paused execution.
func (c *Client) CompleteHumanTask(id string, decision map[string]any, note string) (map[string]any, error) {
	body := map[string]any{"decision": decision}
	if note != "" {
		body["note"] = note
	}
	b, err := c.do("POST", "/v1/human-tasks/"+pathEscape(id)+"/complete", body)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// RejectHumanTask rejects a task and resumes its paused execution.
func (c *Client) RejectHumanTask(id, note string, decision map[string]any) (map[string]any, error) {
	body := map[string]any{"note": note, "decision": decision}
	b, err := c.do("POST", "/v1/human-tasks/"+pathEscape(id)+"/reject", body)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ExpireHumanTask marks an overdue task expired (force overrides the deadline).
func (c *Client) ExpireHumanTask(id string, force bool) (map[string]any, error) {
	b, err := c.do("POST", "/v1/human-tasks/"+pathEscape(id)+"/expire", map[string]any{"force": force})
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (c *Client) ListTemplates() ([]any, error) {
	b, err := c.do("GET", "/v1/templates", nil)
	if err != nil {
		return nil, err
	}
	var out []any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// GetTemplate fetches a single built-in template definition by name.
func (c *Client) GetTemplate(name string) (map[string]any, error) {
	b, err := c.do("GET", "/v1/templates/"+pathEscape(name), nil)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ListExecutions proxies the engine execution list (supports ?limit etc.).
// query may be a raw string ("limit=20&status=success") or "" for defaults.
// The engine returns {data: []}; UnwrapExecutions normalizes to []any so
// callers accept both the envelope and a bare array.
func (c *Client) ListExecutions(query string) ([]any, error) {
	p := "/v1/executions"
	if query != "" {
		if !strings.HasPrefix(query, "?") {
			query = "?" + query
		}
		p += query
	}
	b, err := c.do("GET", p, nil)
	if err != nil {
		return nil, err
	}
	return UnwrapExecutions(b)
}

// ListExecutionsWithParams builds the allowlisted query
// (limit/offset/workflowId/status/triggeredBy/includeData) and returns the unwrapped list.
func (c *Client) ListExecutionsWithParams(params map[string]string) ([]any, error) {
	allowed := []string{"limit", "offset", "workflowId", "status", "triggeredBy", "includeData"}
	q := url.Values{}
	for _, k := range allowed {
		if v, ok := params[k]; ok && v != "" {
			q.Set(k, v)
		}
	}
	qs := q.Encode()
	p := "/v1/executions"
	if qs != "" {
		p += "?" + qs
	}
	b, err := c.do("GET", p, nil)
	if err != nil {
		return nil, err
	}
	return UnwrapExecutions(b)
}

// UnwrapExecutions normalizes GET /v1/executions payloads: the engine returns
// {data: [...]}, older mocks return a bare array. Accepts both.
func UnwrapExecutions(b []byte) ([]any, error) {
	if len(b) == 0 {
		return []any{}, nil
	}
	var arr []any
	if err := json.Unmarshal(b, &arr); err == nil {
		return arr, nil
	}
	var env struct {
		Data []any `json:"data"`
	}
	if err := json.Unmarshal(b, &env); err != nil {
		return nil, fmt.Errorf("synapseone decode: %w", err)
	}
	if env.Data == nil {
		return []any{}, nil
	}
	return env.Data, nil
}

// TestRun tries a definition without saving (POST /v1/workflows/test-run).
// Pass workflowID to attach the run to a saved workflow's history.
func (c *Client) TestRun(definition any, input any, workflowID ...string) (map[string]any, error) {
	if input == nil {
		input = map[string]any{}
	}
	body := map[string]any{"definition": definition, "input": input}
	if len(workflowID) > 0 && workflowID[0] != "" {
		body["workflowId"] = workflowID[0]
	}
	b, err := c.do("POST", "/v1/workflows/test-run", body)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (c *Client) GetExecution(id string) (map[string]any, error) {
	return c.GetExecutionWithData(id, false)
}

// GetExecutionWithData fetches one execution; includeData=true adds per-node I/O.
func (c *Client) GetExecutionWithData(id string, includeData bool) (map[string]any, error) {
	p := "/v1/executions/" + pathEscape(id)
	if includeData {
		p += "?includeData=true"
	}
	b, err := c.do("GET", p, nil)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// CancelExecution cancels a queued or human-paused execution. Running
// executions return 409 because their worker/runner owns the lease.
func (c *Client) CancelExecution(id, reason string) (map[string]any, error) {
	body := map[string]any{}
	if reason != "" {
		body["reason"] = reason
	}
	b, err := c.do("POST", "/v1/executions/"+pathEscape(id)+"/cancel", body)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// LakehouseUsage returns the tenant's Iceberg catalog usage and quotas.
func (c *Client) LakehouseUsage() (map[string]any, error) {
	return c.getJSON("/v1/lakehouse/usage")
}

// LakehouseNamespaces lists tenant-scoped Iceberg namespaces.
func (c *Client) LakehouseNamespaces() (map[string]any, error) {
	return c.getJSON("/v1/lakehouse/namespaces")
}

// LakehouseCreateNamespace creates an Iceberg namespace.
func (c *Client) LakehouseCreateNamespace(name string) (map[string]any, error) {
	return c.postJSON("/v1/lakehouse/namespaces", map[string]any{"name": name})
}

// LakehouseDeleteNamespace removes an empty Iceberg namespace.
func (c *Client) LakehouseDeleteNamespace(namespace string) (map[string]any, error) {
	return c.deleteJSON("/v1/lakehouse/namespaces/" + pathEscape(namespace))
}

// LakehouseTables lists tables in one namespace.
func (c *Client) LakehouseTables(namespace string) (map[string]any, error) {
	return c.getJSON("/v1/lakehouse/namespaces/" + pathEscape(namespace) + "/tables")
}

// LakehouseCreateTable creates an Iceberg table from a name/schema contract.
func (c *Client) LakehouseCreateTable(namespace string, input map[string]any) (map[string]any, error) {
	return c.postJSON("/v1/lakehouse/namespaces/"+pathEscape(namespace)+"/tables", input)
}

// LakehouseTable fetches one Iceberg table's metadata.
func (c *Client) LakehouseTable(namespace, table string) (map[string]any, error) {
	return c.getJSON("/v1/lakehouse/namespaces/" + pathEscape(namespace) + "/tables/" + pathEscape(table))
}

// LakehouseDeleteTable removes an Iceberg table; data files follow the
// service's explicit retention/cleanup policy.
func (c *Client) LakehouseDeleteTable(namespace, table string) (map[string]any, error) {
	return c.deleteJSON("/v1/lakehouse/namespaces/" + pathEscape(namespace) + "/tables/" + pathEscape(table))
}

// LakehouseAppend appends rows to an Iceberg table. idempotencyKey may be empty.
func (c *Client) LakehouseAppend(namespace, table string, rows []map[string]any, idempotencyKey string) (map[string]any, error) {
	body := map[string]any{"rows": rows}
	if idempotencyKey != "" {
		body["idempotencyKey"] = idempotencyKey
	}
	return c.postJSON("/v1/lakehouse/namespaces/"+pathEscape(namespace)+"/tables/"+pathEscape(table)+"/rows", body)
}

// LakehouseQuery scans a table, optionally at a historical snapshot.
func (c *Client) LakehouseQuery(namespace, table string, limit int, snapshotID string) (map[string]any, error) {
	body := map[string]any{}
	if limit > 0 {
		body["limit"] = limit
	}
	if snapshotID != "" {
		body["snapshotId"] = snapshotID
	}
	return c.postJSON("/v1/lakehouse/namespaces/"+pathEscape(namespace)+"/tables/"+pathEscape(table)+"/query", body)
}

// LakehouseSnapshots lists the table's Iceberg snapshots.
func (c *Client) LakehouseSnapshots(namespace, table string) (map[string]any, error) {
	return c.getJSON("/v1/lakehouse/namespaces/" + pathEscape(namespace) + "/tables/" + pathEscape(table) + "/snapshots")
}

// LakehouseEvolveSchema applies additive schema evolution to a table.
func (c *Client) LakehouseEvolveSchema(namespace, table string, add []map[string]any) (map[string]any, error) {
	return c.postJSON("/v1/lakehouse/namespaces/"+pathEscape(namespace)+"/tables/"+pathEscape(table)+"/schema", map[string]any{"add": add})
}

// WarehouseBaseToLakehouse creates a durable Base→Stream→Iceberg change-log job.
func (c *Client) WarehouseBaseToLakehouse(input map[string]any) (map[string]any, error) {
	return c.postJSON("/v1/warehouse/etl/base-lakehouse", input)
}

// WarehousePreviewOCS infers schema/rows for an authorized OCS CSV/JSONL/Parquet object.
func (c *Client) WarehousePreviewOCS(input map[string]any) (map[string]any, error) {
	return c.postJSON("/v1/warehouse/etl/ocs/preview", input)
}

// WarehouseImportOCS imports an authorized OCS CSV/JSONL/Parquet object into a dataset.
func (c *Client) WarehouseImportOCS(input map[string]any) (map[string]any, error) {
	return c.postJSON("/v1/warehouse/etl/ocs", input)
}

func (c *Client) getJSON(path string) (map[string]any, error) {
	b, err := c.do("GET", path, nil)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (c *Client) postJSON(path string, body any) (map[string]any, error) {
	b, err := c.do("POST", path, body)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (c *Client) deleteJSON(path string) (map[string]any, error) {
	b, err := c.do("DELETE", path, nil)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// TriggerWebhook fires a public inbound webhook: ANY /webhook/:path (no auth).
// It triggers the ACTIVE workflow whose webhook node declares that path.
//
// The gateway proxies /webhook/* to the workflow service; the 300s gateway
// budget is the default timeout. No auth headers are sent even if the client
// has a token configured.
func TriggerWebhook(webhookBaseURL, path string, payload any) (map[string]any, error) {
	return TriggerWebhookWithMethod(webhookBaseURL, path, payload, "")
}

// TriggerWebhookWithMethod is TriggerWebhook with an explicit HTTP method
// (default GET for nil payload, POST otherwise).
func TriggerWebhookWithMethod(webhookBaseURL, path string, payload any, method string) (map[string]any, error) {
	base := strings.TrimRight(webhookBaseURL, "/")
	clean := strings.Trim(strings.SplitN(strings.Trim(path, "/"), "?", 2)[0], "/")
	if clean == "" {
		return nil, fmt.Errorf("synapseone webhook: path required")
	}
	if method == "" {
		method = "POST"
		if payload == nil {
			method = "GET"
		}
	}
	method = strings.ToUpper(method)
	url := base + "/webhook/" + clean
	var r io.Reader
	if payload != nil && method != "GET" && method != "HEAD" {
		b, err := json.Marshal(payload)
		if err != nil {
			return nil, fmt.Errorf("synapseone encode /webhook/%s: %w", clean, err)
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, r)
	if err != nil {
		return nil, fmt.Errorf("synapseone request /webhook/%s: %w", clean, err)
	}
	if r != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	httpClient := &http.Client{Timeout: WebhookTimeout}
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("synapseone network /webhook/%s: %w", clean, err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("synapseone %d /webhook/%s: %s", resp.StatusCode, clean, truncate(string(b), 500))
	}
	if len(b) == 0 {
		return map[string]any{}, nil
	}
	var out map[string]any
	if err := json.Unmarshal(b, &out); err != nil {
		return nil, fmt.Errorf("synapseone decode: %w", err)
	}
	return out, nil
}
