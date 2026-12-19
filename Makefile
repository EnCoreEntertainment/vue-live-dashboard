.PHONY: up down dev build start test lint typecheck e2e soak screenshots

up:
	docker compose up --build

down:
	docker compose down -v

dev:
	npm run dev

build:
	npm run build

start:
	npm run start

test:
	npm test

lint:
	npm run lint

typecheck:
	npm run typecheck

e2e:
	npm run e2e

soak:
	npm run soak

screenshots:
	npm run screenshots
