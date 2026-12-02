-- video appearances can carry a best-frame thumbnail stored at /media/<event>/f/<face id>.jpg
ALTER TABLE faces ADD COLUMN thumb boolean NOT NULL DEFAULT false;
