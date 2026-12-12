FROM node:22-alpine              
WORKDIR /app                     
COPY package*.json ./            
RUN npm ci                       
COPY . .                        
RUN npx prisma generate         
RUN npm run build               
EXPOSE 4000
# No `prisma migrate deploy` here: the image ships no migrations directory.
# Schema synchronization is done once per stack start by the one-shot
# `db-sync` service in docker-compose.yml (`npm run db:push`).
CMD ["npm", "start"]