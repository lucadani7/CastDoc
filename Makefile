# CastDoc — common commands. `make help` lists them.

PNPM ?= pnpm

# nginx is optional: `make dev` starts it only when it is installed.
HAS_NGINX := $(shell command -v nginx >/dev/null 2>&1 && echo yes)

.DEFAULT_GOAL := help
.PHONY: help install dev dev-backend dev-frontend build test format lint typecheck check doctor clean clean-cache up down logs nginx-dev nginx-stop samples

help: ## Show the available commands
	@grep -E '^[a-zA-Z_-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  \033[36m%-14s\033[0m %s\n", $$1, $$2}'

install: ## Install dependencies (root tooling, backend, frontend)
	$(PNPM) install
	cd backend && $(PNPM) install
	cd frontend && $(PNPM) install

dev: ## Start backend, frontend and Nginx (if installed) together; Ctrl+C stops all
	@if [ -n "$(HAS_NGINX)" ]; then echo "==> Open http://localhost:8080 (Nginx -> Vite + backend)"; \
	else echo "==> nginx not found, open http://localhost:5173 (install nginx to get http://localhost:8080)"; fi
	@$(MAKE) -j3 --no-print-directory dev-backend dev-frontend $(if $(HAS_NGINX),nginx-dev,)

dev-backend: ## Start only the backend (http://localhost:3001)
	cd backend && $(PNPM) dev

dev-frontend: ## Start only the frontend (http://localhost:5173)
	cd frontend && $(PNPM) dev

build: ## Production build (backend: tsc, frontend: Vite)
	cd backend && $(PNPM) build
	cd frontend && $(PNPM) build

test: ## Run the backend tests
	cd backend && $(PNPM) test

format: ## Format and auto-fix the whole repo with Biome
	$(PNPM) fix

lint: ## Check formatting and lint rules with Biome (no changes)
	$(PNPM) check

typecheck: ## Type-check the backend
	cd backend && $(PNPM) typecheck

check: typecheck lint test build ## All checks, as before a commit

doctor: ## Check which conversion tools are installed
	@for t in node $(PNPM) pandoc soffice ps2pdf pdf2ps; do \
	    if command -v $$t >/dev/null 2>&1; then printf "  ok       %s\n" $$t; \
	    else printf "  MISSING  %s\n" $$t; fi; \
	done

up: ## Build and start everything behind Nginx (http://localhost:8080)
	docker compose up --build -d

down: ## Stop the Nginx stack
	docker compose down

logs: ## Follow the logs of the Nginx stack
	docker compose logs -f

nginx-dev: ## Run only the local Nginx in the foreground on http://localhost:8080
	@mkdir -p .nginx/logs .nginx/tmp
	@nginx -p $(CURDIR)/.nginx -c $(CURDIR)/deploy/nginx.dev.conf -e stderr \
	|| echo "nginx stopped or failed to start (is port 8080 already in use?)"

nginx-stop: ## Stop a local Nginx that is still running (e.g. after a crash)
	nginx -p $(CURDIR)/.nginx -c $(CURDIR)/deploy/nginx.dev.conf -e stderr -s stop

samples: ## Generate 2 large PPTX decks and 10 DOCX reports in samples/ for trying out conversions
	node scripts/make-samples.mjs
	node scripts/make-docs.mjs

clean: ## Remove generated files (dist, conversion cache)
	rm -rf backend/dist frontend/dist backend/data

clean-cache: ## Remove only the conversion cache
	rm -rf backend/data/cache
